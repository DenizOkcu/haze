import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {buildWorkspaceGraph, type GraphBuildOptions} from '../../../src/core/graph/buildGraph.js';
import {readManifest, type GraphStore} from '../../../src/core/graph/store.js';

let tempDir: string;
let workspace: string;
let store: GraphStore;
let originalCwd: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haze-graph-build-'));
  workspace = path.join(tempDir, 'project');
  await fs.mkdir(workspace);
  await fs.writeFile(path.join(workspace, 'a.ts'), 'export function alpha() {\n  return 1;\n}\n');
  await fs.writeFile(path.join(workspace, 'b.ts'), 'export function beta() {\n  return alpha();\n}\n');
  store = {dir: path.join(tempDir, 'store'), graphPath: '', manifestPath: '', cacheDir: ''};
  store.graphPath = path.join(store.dir, 'graph.json');
  store.manifestPath = path.join(store.dir, 'manifest.json');
  store.cacheDir = path.join(store.dir, 'cache');
  originalCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tempDir, {recursive: true, force: true});
});

const build = (options: GraphBuildOptions = {}) => buildWorkspaceGraph({store, ...options});

describe('buildWorkspaceGraph', () => {
  it('writes graph and manifest with a fingerprint and a hash per file signature', async () => {
    const result = await build();
    expect(result.unchanged).toBeUndefined();
    const manifest = await readManifest(store);
    expect(manifest?.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(Object.values(manifest!.files).map(signature => signature.hash)).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[0-9a-f]{32}$/)]);
  });

  it('skips every write and every source read on an unchanged tree', async () => {
    await build();
    const mtimeBefore = (await fs.stat(store.graphPath)).mtimeMs;
    const reads = vi.spyOn(fs, 'readFile');
    const result = await build();
    expect(result.unchanged).toBe(true);
    expect((await fs.stat(store.graphPath)).mtimeMs).toBe(mtimeBefore);
    expect(reads.mock.calls.map(call => String(call[0])).filter(file => file.endsWith('.ts'))).toEqual([]);
    reads.mockRestore();
  });

  it('reparses only the file whose content changed; a graph-neutral edit changes nothing', async () => {
    await build();
    // Same symbols and edges: the resolved graph is identical, so nothing is rewritten.
    await fs.writeFile(path.join(workspace, 'b.ts'), 'export function beta() {\n  return 2;\n}\n');
    expect((await build()).unchanged).toBe(true);
    await fs.writeFile(path.join(workspace, 'b.ts'), 'export function beta() {\n  return 2;\n}\nexport function gamma() {}\n');
    const result = await build();
    expect(result.parsedFiles).toBe(1);
    expect(result.cachedFiles).toBe(1);
    expect(result.unchanged).toBeUndefined();
  });

  it('records a refused shrink in graphBuildStatus without rejecting the shared ensure', async () => {
    const {ensureGraphInBackground, graphBuildStatus} = await import('../../../src/core/graph/buildGraph.js');
    for (let i = 0; i < 300; i += 1) await fs.writeFile(path.join(workspace, `big${i}.ts`), 'export function a() {}\nexport function b() {}\n');
    await build();
    for (let i = 0; i < 300; i += 1) await fs.rm(path.join(workspace, `big${i}.ts`));
    await expect(ensureGraphInBackground({build: () => build()})).resolves.toBeUndefined();
    expect(graphBuildStatus()?.error).toContain('Refusing to shrink');
    expect(graphBuildStatus()?.ok).toBe(false);
  });

  it('walk rules: vendored, minified, oversized, gitignored and secret files stay out of the graph', async () => {
    const write = (rel: string, content = 'export const x = 1;\n') => fs.mkdir(path.dirname(path.join(workspace, rel)), {recursive: true}).then(() => fs.writeFile(path.join(workspace, rel), content));
    await write('vendor/lib.ts');
    await write('app.min.js', 'var a=1;');
    // Just above the 150 KB bundle threshold (200,000 bytes).
    await write('huge.ts', `${'// filler line\n'.repeat(15_400)}export const huge = 1;\n`);
    await write('ignored/secret.ts');
    await fs.writeFile(path.join(workspace, '.gitignore'), 'ignored/\n');
    await write('.env.ts');
    await write('kept.ts');
    const result = await build();
    const indexed = result.graph.nodes.filter(node => node.kind === 'file').map(node => node.file).sort();
    expect(indexed).toEqual(['a.ts', 'b.ts', 'kept.ts']);
    expect(result.graph.fileCount).toBe(3);
    expect(result.skippedLarge).toBe(1);
    // Change detection tracks only files the graph actually indexed.
    expect(Object.keys((await readManifest(store))!.files).sort()).toEqual(['a.ts', 'b.ts', 'kept.ts']);
  });

  it('reports a walk that stopped at its entry budget', async () => {
    const result = await build({maxWalkEntries: 2});
    expect(result.walkCappedAt).toBe(2);
    expect((await build()).walkCappedAt).toBeUndefined();
  });

  it('shares one build between concurrent callers; a force request runs after it', async () => {
    const first = build();
    const second = build();
    expect(second).toBe(first);
    await first;
    const progress = vi.fn();
    const forced = await build({force: true, onProgress: progress});
    expect(forced.unchanged).toBeUndefined();
    expect(progress).toHaveBeenCalledTimes(2);
  });
});
