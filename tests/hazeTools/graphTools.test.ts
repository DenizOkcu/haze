import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// Graph storage is redirected to a temp "home" so these tests never touch ~/.haze.
const haze = vi.hoisted(() => ({dir: ''}));
vi.mock('../../src/core/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/paths.js')>()),
  get HAZE_DIR() {
    return haze.dir;
  },
}));

import {graphTools} from '../../src/llm/tools/graphTools.js';
import {fileTools} from '../../src/llm/tools/fileTools.js';
import {resetStoredGraphCache} from '../../src/llm/tools/graphLookup.js';
import {noteGraphMutation} from '../../src/core/graph/buildGraph.js';
import {graphStoreFor} from '../../src/core/graph/store.js';

const call = (tool: keyof typeof graphTools, input: Record<string, unknown>) =>
  graphTools[tool].execute!(input, {toolCallId: '1', messages: []}) as Promise<Record<string, unknown>>;

let tempDir: string;
let workspace: string;
let originalCwd: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haze-graph-tools-'));
  workspace = path.join(tempDir, 'project with spaces');
  await fs.mkdir(workspace, {recursive: true});
  await fs.writeFile(path.join(workspace, 'a.ts'), 'export function greet() {\n  return 1;\n}\n');
  haze.dir = path.join(tempDir, 'haze-home');
  originalCwd = process.cwd();
  process.chdir(workspace);
});

afterEach(async () => {
  process.chdir(originalCwd);
  await fs.rm(tempDir, {recursive: true, force: true});
});

describe('graph tools', () => {
  it('build the graph before the first query instead of answering graph_not_built', async () => {
    const result = await call('graphExplain', {symbol: 'greet'});

    expect(result).toMatchObject({ok: true, toolName: 'graphExplain'});
    expect(result.graph).toMatchObject({stale: false});
    // Stored under ~/.haze/graphs/<project path>, with unsafe characters encoded.
    // process.cwd() is the real path (macOS resolves /var to /private/var).
    const expected = path.join(haze.dir, 'graphs', encodePath(path.dirname(await fs.realpath(workspace))), 'project~20with~20spaces');
    await fs.access(path.join(expected, 'graph.json'));
  });

  it('ambiguous lookups pick the source symbol and report the alternatives', async () => {
    await fs.mkdir(path.join(workspace, 'src'), {recursive: true});
    await fs.mkdir(path.join(workspace, 'tests'), {recursive: true});
    await fs.writeFile(path.join(workspace, 'src', 'run.ts'), 'export function run() {}\n');
    await fs.writeFile(path.join(workspace, 'tests', 'run.test.ts'), 'export function run() {}\n');

    const explained = await call('graphExplain', {symbol: 'run'});
    expect(explained).toMatchObject({
      ok: true,
      node: {label: 'run', file: 'src/run.ts'},
      note: expect.stringContaining('matches 2 symbols'),
      alternatives: [{label: 'run', kind: 'function', file: 'tests/run.test.ts', line: 1}],
    });
    const narrowed = await call('graphExplain', {symbol: 'run', file: 'tests/run.test.ts'});
    expect(narrowed).toMatchObject({ok: true, node: {file: 'tests/run.test.ts'}});
    expect(narrowed).not.toHaveProperty('note');
    expect(narrowed).not.toHaveProperty('alternatives');
    await fs.writeFile(path.join(workspace, 'src', 'main.ts'), 'import {run} from "./run.js";\nrun();\n');
    // Raw fs writes bypass the tool wrapper that notes mutations; do it by hand here.
    noteGraphMutation();
    expect(await call('graphPath', {from: 'run', to: 'main', toFile: 'src/main.ts'})).toMatchObject({
      ok: true,
      from: 'run',
      to: 'main.ts',
      hops: 1,
      notes: [expect.stringContaining('from: "run" matches 2 symbols')],
    });
  });

  it('a noted mutation ends the freshness window so the next call picks up new files', async () => {
    expect(await call('graphExplain', {symbol: 'greet'})).toMatchObject({ok: true});
    expect((await call('graphExplain', {symbol: 'later'})).error).toContain('No graph node matches');

    await fs.writeFile(path.join(workspace, 'b.ts'), 'export function later() {\n  return 2;\n}\n');
    noteGraphMutation(); // what every mutating tool wrapper does on success
    const refreshed = await call('graphExplain', {symbol: 'later'});
    expect(refreshed).toMatchObject({ok: true, graph: {stale: false}});
    expect(refreshed.error).toBeUndefined();
  });

  it('a second graph call inside the freshness window does not rebuild', async () => {
    const first = await call('graphSearch', {query: 'greet'});
    expect(first).toMatchObject({ok: true, refresh: {ok: true}});
    // process.cwd() is the real path (macOS resolves /var to /private/var).
    const graphPath = graphStoreFor(process.cwd()).graphPath;
    const before = (await fs.stat(graphPath)).mtimeMs;
    // An unnoted change is invisible for up to the freshness window …
    await fs.writeFile(path.join(workspace, 'c.ts'), 'export function unseen() {}\n');
    expect((await call('graphExplain', {symbol: 'unseen'})).error).toContain('No graph node matches');
    expect((await fs.stat(graphPath)).mtimeMs).toBe(before);
  });

  it('reports a failed refresh truthfully instead of blaming changed files', async () => {
    const many = Array.from({length: 300}, (_, i) => `export function f${i}a() {}\nexport function f${i}b() {}\n`).join('\n');
    await fs.writeFile(path.join(workspace, 'big.ts'), many);
    expect(await call('graphRebuild', {})).toMatchObject({ok: true});
    await fs.rm(path.join(workspace, 'big.ts'));
    // The next refresh would drop almost every node: the shrink guard refuses it.
    const result = await call('graphSearch', {query: 'greet'});
    expect(result).toMatchObject({
      ok: true,
      refresh: {ok: false, error: expect.stringContaining('Refusing to shrink')},
      note: expect.stringContaining('Run graphRebuild with force if the file loss is intentional.'),
    });
    expect(result).not.toHaveProperty('staleNote');
  });
});

describe('graph discovery tools', () => {
  it('graphSearch finds a symbol by name with its definition site', async () => {
    const result = await call('graphSearch', {query: 'greet', limit: 10});
    expect(result).toMatchObject({ok: true, toolName: 'graphSearch', truncated: false});
    expect(result.matches).toEqual([{label: 'greet', kind: 'function', file: 'a.ts', line: 1, degree: expect.any(Number)}]);
    expect(await call('graphSearch', {query: 'nothingNamedThis'})).toMatchObject({ok: true, matches: [], hint: expect.stringContaining('fall back to grep')});
  });

  it('graphQuery reports structured seeds next to the seed count', async () => {
    const result = await call('graphQuery', {question: 'greet'});
    expect(result).toMatchObject({
      ok: true,
      seedCount: expect.any(Number),
      seeds: expect.arrayContaining([expect.objectContaining({label: 'greet', kind: 'function', file: 'a.ts', line: 1})]),
    });
    expect(result.seeds).toHaveLength(result.seedCount);
    expect(result).not.toHaveProperty('hint');
  });

  it('graphOutline maps the workspace files to the symbols they define', async () => {
    const result = await call('graphOutline', {path: '.'});
    expect(result).toMatchObject({ok: true, toolName: 'graphOutline', totalFiles: 1, truncated: false});
    expect(result.directories).toEqual([{path: '.', files: 1, entries: [{file: 'a.ts', symbols: ['greet']}]}]);
    expect(await call('graphOutline', {path: 'nope'})).toMatchObject({ok: true, totalFiles: 0, hint: expect.stringContaining('listFiles')});
  });

  it('graphOutline limits are inputs, so truncation has a remedy', async () => {
    for (const name of ['one', 'two']) await fs.writeFile(path.join(workspace, `${name}.ts`), `export function ${name}A() {}\nexport function ${name}B() {}\n`);
    noteGraphMutation();
    const cut = await call('graphOutline', {path: '.', maxFilesPerDirectory: 2, maxSymbolsPerFile: 1});
    // Two files per directory, one symbol per file: `two.ts` and `oneB` are cut.
    expect(cut.directories).toEqual([{path: '.', files: 3, entries: [{file: 'a.ts', symbols: ['greet']}, {file: 'one.ts', symbols: ['oneA']}]}]);
    expect(cut.truncated).toBe(true);
    const raised = await call('graphOutline', {path: '.', maxFilesPerDirectory: 5, maxSymbolsPerFile: 2});
    // 3 files and 2 symbols fit: raising the limits clears `truncated`.
    expect(raised).toMatchObject({ok: true, truncated: false, directories: [{path: '.', files: 3, entries: [
      {file: 'a.ts', symbols: ['greet']},
      {file: 'one.ts', symbols: ['oneA', 'oneB']},
      {file: 'two.ts', symbols: ['twoA', 'twoB']},
    ]}]});
  });

  it('graphAffected states its floor caveat on non-empty results too', async () => {
    await fs.writeFile(path.join(workspace, 'c.ts'), 'import {greet} from "./a.js";\nexport function caller() { greet(); }\n');
    noteGraphMutation();
    const affected = await call('graphAffected', {symbol: 'greet'});
    expect(affected).toMatchObject({
      ok: true,
      affected: expect.arrayContaining([{label: 'caller', kind: 'function', file: 'c.ts', depth: 1, via: 'calls [INFERRED] at c.ts:2'}]),
      caveat: expect.stringContaining('treat this as a floor'),
    });
    expect(affected).not.toHaveProperty('hint');
  });

  it('grep lists definition sites from the graph when the pattern names a symbol', async () => {
    await fs.writeFile(path.join(workspace, 'c.ts'), 'export function specialWidget() {\n  return 2;\n}\n');
    await call('graphRebuild', {});
    const grep = (pattern: string) => fileTools.grep.execute!({pattern, path: '.', contextLines: 0, maxMatches: 20, caseInsensitive: false, includeIgnored: false}, {toolCallId: 'g', messages: []}) as Promise<Record<string, unknown>>;

    const declared = await grep('function specialWidget');
    expect(declared.definitions).toEqual([{label: 'specialWidget', kind: 'function', file: 'c.ts', line: 1, degree: expect.any(Number)}]);
    expect((declared as {totalMatches: number}).totalMatches).toBe(1);

    const bare = await grep('specialWidget');
    expect(bare.definitions).toEqual(declared.definitions);

    // A real regex is a text search: no graph field is added.
    const regex = await grep('special|other\\d+');
    expect('definitions' in regex).toBe(false);
  });

  it('listFiles outline mode maps files to their symbols and fails honestly without a graph', async () => {
    await call('graphRebuild', {});
    const outline = await fileTools.listFiles.execute!({path: '.', mode: 'outline', recursive: false, maxEntries: 100, includeIgnored: false, includeSizes: false}, {toolCallId: 'l', messages: []}) as Record<string, unknown>;
    expect(outline).toMatchObject({ok: true, mode: 'outline', totalFiles: 1});
    expect(outline.directories).toEqual([{path: '.', files: 1, entries: [{file: 'a.ts', symbols: ['greet']}]}]);

    resetStoredGraphCache();
    haze.dir = path.join(tempDir, 'empty-haze-home');
    const missing = await fileTools.listFiles.execute!({path: '.', mode: 'outline', recursive: false, maxEntries: 100, includeIgnored: false, includeSizes: false}, {toolCallId: 'l2', messages: []}) as Record<string, unknown>;
    expect(missing).toMatchObject({ok: false, reasonCode: 'graph_not_built', recoverable: true});
  });

  it('keeps vendored and bundled files out of the graph', async () => {
    await fs.mkdir(path.join(workspace, 'vendor'), {recursive: true});
    await fs.writeFile(path.join(workspace, 'vendor/lib.ts'), 'export function vendoredHelper() {\n  return 3;\n}\n');
    await fs.writeFile(path.join(workspace, 'bundle.ts'), `export function bundledFn() {}\n// ${'x'.repeat(151_000)}\n`);
    const rebuilt = await call('graphRebuild', {});
    expect(rebuilt).toMatchObject({ok: true, skippedLarge: 1});
    expect(await call('graphSearch', {query: 'vendoredHelper'})).toMatchObject({matches: []});
    expect(await call('graphSearch', {query: 'bundledFn'})).toMatchObject({matches: []});
    expect(await call('graphSearch', {query: 'greet'})).toMatchObject({matches: [expect.objectContaining({file: 'a.ts'})]});
  });
});

/** Mirrors the store's key encoding for the temp dir prefix of the workspace path. */
function encodePath(root: string): string {
  return root
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) =>
      Array.from(segment.replace(/:$/, ''))
        .map((char) => (/[A-Za-z0-9._-]/.test(char) ? char : `~${char.codePointAt(0)!.toString(16).toUpperCase()}`))
        .join(''),
    )
    .join('/');
}
