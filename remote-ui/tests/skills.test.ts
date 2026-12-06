import { peerHarness } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SkillManager } from '../../src/remote/server/skills.js';
import { isSkillRequest } from '../../src/remote/shared/skills.js';
import { startRemote } from '../../src/remote/server/server.js';
import { connection, until } from './helpers.js';

const markdown = (name: string, description = 'A useful workflow') => `---\nname: ${name}\ndescription: ${description}\n---\n\n# Procedure\nInspect and report.\n`;
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'haze-skills-'));
  const home = join(base, 'home'), cwd = join(base, 'project');
  await mkdir(home); await mkdir(cwd);
  const manager = new SkillManager([{ id: 'project-1', name: 'Project', cwd }], home);
  const create = (directory: string, scopeId = 'project-1') => manager.execute({ type: 'skill-create', requestId: 'create', directory, scopeId, content: markdown(directory) }, () => true);
  return { base, home, cwd, manager, create, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test('skills discover both scopes, preserve duplicate names, create/edit persistently, reject conflicts and invalid documents', async () => {
  const f = await fixture();
  try {
    const first = (await f.create('review')).document!;
    const global = (await f.create('review', 'global')).document!;
    // Remotely created global skills carry an auditable marker after the frontmatter.
    assert.match(global.content, /^---\r?\n[\s\S]*?\r?\n---\r?\n<!-- created via haze-remote \d{4}-\d{2}-\d{2}T[\d:.]+Z -->\r?\n/);
    assert.equal(global.name, 'review', 'Frontmatter still parses with the marker present');
    assert.ok(!first.content.includes('created via haze-remote'), 'Project-scope creates carry no marker');
    const catalog = await f.manager.catalog();
    assert.equal(catalog.skills.length, 2); assert.equal(catalog.scopes.length, 2);
    const updated = await f.manager.execute({ type: 'skill-save', requestId: 'save', skillId: first.id, revision: first.revision, content: markdown('review', 'Updated description') }, () => true);
    assert.equal(updated.document!.description, 'Updated description');
    assert.equal(await readFile(first.path, 'utf8'), updated.document!.content);
    await assert.rejects(f.manager.execute({ type: 'skill-save', requestId: 'stale', skillId: first.id, revision: first.revision, content: first.content }, () => true), /changed on disk/);
    await assert.rejects(f.create('review'), /already exists/);
    await assert.rejects(f.manager.execute({ type: 'skill-save', requestId: 'bad', skillId: first.id, revision: updated.document!.revision, content: 'not frontmatter' }, () => true), /frontmatter/);
    await writeFile(first.path, 'broken YAML');
    assert.match((await f.manager.catalog()).skills.find(skill => skill.id === first.id)!.error!, /frontmatter/);
    const broken = (await f.manager.execute({ type: 'skill-read', requestId: 'read', skillId: first.id }, () => true)).document!;
    await f.manager.execute({ type: 'skill-save', requestId: 'repair', skillId: first.id, revision: broken.revision, content: markdown('review') }, () => true);
    await assert.rejects(f.manager.execute({ type: 'skills-list', requestId: 'revoked' }, () => false), /approved/);
  } finally { await f.cleanup(); }
});

test('skills reject browser paths, symlinks, hardlinks, oversized files, and unsafe roots', async () => {
  assert.equal(isSkillRequest({ type: 'skill-create', requestId: 'a', scopeId: 'project-1', directory: '../escape', content: markdown('x') }), false);
  assert.equal(isSkillRequest({ type: 'skill-read', requestId: 'a', skillId: '/arbitrary/path' }), false);
  const f = await fixture();
  try {
    const first = (await f.create('regular')).document!;
    const root = join(f.cwd, '.haze', 'skills');
    const target = join(f.base, 'outside.md'); await writeFile(target, markdown('outside'));
    for (const name of ['symlink', 'hardlink', 'oversized']) await mkdir(join(root, name));
    await symlink(target, join(root, 'symlink', 'SKILL.md'));
    await link(target, join(root, 'hardlink', 'SKILL.md'));
    await writeFile(join(root, 'oversized', 'SKILL.md'), 'x'.repeat(256 * 1024 + 1));
    const catalog = await f.manager.catalog();
    assert.deepEqual(catalog.skills.map(skill => skill.id), [first.id]); assert.equal(catalog.warnings.length, 3);
    await rm(join(f.cwd, '.haze'), { recursive: true });
    await symlink(f.home, join(f.cwd, '.haze'));
    assert.equal((await f.manager.catalog()).skills.length, 0);
    await assert.rejects(f.create('blocked'), /Symlinked/);
    assert.equal(await readFile(target, 'utf8'), markdown('outside'));
  } finally { await f.cleanup(); }
});

test('frontmatter-only global skills without a trailing newline still parse with the remote marker', async () => {
  const f = await fixture();
  try {
    const bare = (await f.manager.execute({ type: 'skill-create', requestId: 'create', scopeId: 'global', directory: 'bare',
      content: '---\nname: bare\ndescription: No trailing newline\n---' }, () => true)).document!;
    assert.match(bare.content, /^---\nname: bare\ndescription: No trailing newline\n---\n<!-- created via haze-remote \d{4}-/);
    assert.equal(bare.error, undefined);
    assert.equal(bare.name, 'bare', 'The marker never glues onto the closing frontmatter line');
    const reread = (await f.manager.execute({ type: 'skill-read', requestId: 'read', skillId: bare.id }, () => true)).document!;
    assert.equal(reread.error, undefined);
    assert.equal(reread.name, 'bare');
  } finally { await f.cleanup(); }
});

test('global-scope saves re-stamp the audit marker exactly once; project saves stay verbatim', async () => {
  const f = await fixture();
  const markers = (content: string) => content.match(/<!-- created via haze-remote/g)?.length ?? 0;
  try {
    const created = (await f.create('audited', 'global')).document!;
    // create → save: the marker survives the save, exactly once, in create-time placement.
    const saved = (await f.manager.execute({ type: 'skill-save', requestId: 'save', skillId: created.id, revision: created.revision, content: markdown('audited', 'Edited') }, () => true)).document!;
    assert.equal(markers(saved.content), 1);
    assert.match(saved.content, /^---\r?\n[\s\S]*?\r?\n---\r?\n<!-- created via haze-remote /);
    // A client laundering its own skill with duplicate (stale) markers is deduped to one.
    const laundered = markdown('audited', 'Laundered').replace('# Procedure',
      '<!-- created via haze-remote 2020-01-01T00:00:00.000Z -->\n<!-- created via haze-remote 2021-01-01T00:00:00.000Z -->\n# Procedure');
    const deduped = (await f.manager.execute({ type: 'skill-save', requestId: 'dedupe', skillId: created.id, revision: saved.revision, content: laundered }, () => true)).document!;
    assert.equal(markers(deduped.content), 1);
    assert.ok(!deduped.content.includes('2020-01-01'), 'Stale markers are stripped, not preserved');
    // Frontmatter-only content still parses after the re-stamped save.
    const bare = (await f.manager.execute({ type: 'skill-save', requestId: 'bare', skillId: created.id, revision: deduped.revision, content: '---\nname: audited\ndescription: Bare frontmatter\n---' }, () => true)).document!;
    assert.equal(bare.error, undefined);
    assert.equal(bare.name, 'audited', 'The marker never glues onto the closing frontmatter line');
    assert.match(bare.content, /---\n<!-- created via haze-remote /);
    // Project-scope saves are untouched: no stamping, no dedup, verbatim write.
    const project = (await f.create('verbatim')).document!;
    const edited = (await f.manager.execute({ type: 'skill-save', requestId: 'project', skillId: project.id, revision: project.revision,
      content: markdown('verbatim', 'Edited') + '<!-- created via haze-remote 2020-01-01T00:00:00.000Z -->\n' }, () => true)).document!;
    assert.ok(edited.content.includes('2020-01-01'), 'Project saves write client content verbatim');
    assert.equal(markers(edited.content), 1);
  } finally { await f.cleanup(); }
});

test('skill data and writes require QR-secret enrollment and use encrypted transport', async () => {
  const f = await fixture();
  const transport = peerHarness();
  const remote = await startRemote({ ...transport, cwd: f.cwd, executable: process.execPath,
    args: [resolve('remote-ui/tests/fixtures/agent.mjs')], env: { HOME: f.home, PATH: process.env.PATH! }, confirmFirstEnrollment: false });
  let c: Awaited<ReturnType<typeof connection>> | undefined;
  try {
    await f.create('private-workflow');

    c = await connection({ remote, transport }, remote.local.pin()!.pin);
    assert.equal(c.messages.length, 0);
    await until(() => c!.messages.some(message => message.type === 'snapshot'));
    c.session.send({ type: 'skills-list', requestId: 'catalog' });
    await until(() => c!.messages.some(message => message.requestId === 'catalog'));
    const catalog = c.messages.find(message => message.requestId === 'catalog').catalog;
    assert.equal(catalog.skills[0].name, 'private-workflow');
    c.session.send({ type: 'skill-read', requestId: 'read', skillId: catalog.skills[0].id });
    await until(() => c!.messages.some(message => message.requestId === 'read'));
    const document = c.messages.find(message => message.requestId === 'read').document;
    c.session.send({ type: 'skill-save', requestId: 'save', skillId: document.id, revision: document.revision, content: markdown('private-workflow', 'Encrypted edit') });
    await until(() => c!.messages.some(message => message.requestId === 'save'));
    assert.equal(c.messages.find(message => message.requestId === 'save').document.description, 'Encrypted edit');
    assert.ok(!c.wire.join('').includes('private-workflow')); assert.ok(!c.wire.join('').includes('Encrypted edit'));
    c.session.send({ type: 'skill-create', requestId: 'bad', scopeId: 'project-1', directory: '../escape', content: markdown('x') });
    await until(() => c!.messages.some(message => message.requestId === 'bad'));
    assert.equal(c.messages.find(message => message.requestId === 'bad').type, 'skills-error');
  } finally { c?.session.close(); await remote.close(); await f.cleanup(); }
});
