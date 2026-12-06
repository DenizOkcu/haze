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

  it('refresh before every call picks up files created after the previous query', async () => {
    expect(await call('graphExplain', {symbol: 'greet'})).toMatchObject({ok: true});
    expect((await call('graphExplain', {symbol: 'later'})).error).toContain('No graph node matches');

    await fs.writeFile(path.join(workspace, 'b.ts'), 'export function later() {\n  return 2;\n}\n');
    const refreshed = await call('graphExplain', {symbol: 'later'});
    expect(refreshed).toMatchObject({ok: true, graph: {stale: false}});
    expect(refreshed.error).toBeUndefined();
  });
});

describe('graph discovery tools', () => {
  it('graphSearch finds a symbol by name with its definition site', async () => {
    const result = await call('graphSearch', {query: 'greet', limit: 10});
    expect(result).toMatchObject({ok: true, toolName: 'graphSearch', truncated: false});
    expect(result.matches).toEqual([{label: 'greet', kind: 'function', file: 'a.ts', line: 1, degree: expect.any(Number)}]);
    expect(await call('graphSearch', {query: 'nothingNamedThis'})).toMatchObject({ok: true, matches: [], hint: expect.stringContaining('fall back to grep')});
  });

  it('graphOutline maps the workspace files to the symbols they define', async () => {
    const result = await call('graphOutline', {path: '.'});
    expect(result).toMatchObject({ok: true, toolName: 'graphOutline', totalFiles: 1, truncated: false});
    expect(result.directories).toEqual([{path: '.', files: 1, entries: [{file: 'a.ts', symbols: ['greet']}]}]);
    expect(await call('graphOutline', {path: 'nope'})).toMatchObject({ok: true, totalFiles: 0, hint: expect.stringContaining('listFiles')});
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
