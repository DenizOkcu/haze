import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as grepRunner from '../../src/llm/tools/grepRunner.js';
import {secretSearchExcludeGlobs} from '../../src/core/safety/secretPaths.js';
import fs from '../fsExtra.js';
import os from 'node:os';
import path from 'node:path';
import {hazeTools} from '../../src/llm/hazeTools.js';

describe('grep tool', () => {
  let tmp: string;
  let originalCwd: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haze-grep-test-'));
    originalCwd = process.cwd();
    await fs.ensureDir(path.join(tmp, '.git'));
    process.chdir(tmp);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    await fs.remove(tmp);
  });

  it('appends case-insensitive secret policy exclusions after positive user globs', async () => {
    const run = vi.spyOn(grepRunner, 'runRipgrepBounded').mockRejectedValue(new Error('argument inspection only'));
    await hazeTools.grep.execute({pattern: 'marker', path: '.', glob: '*', contextLines: 0, maxMatches: 10, caseInsensitive: false, includeIgnored: true}, {});
    const args = run.mock.calls[0]![0].args;
    for (const glob of secretSearchExcludeGlobs()) {
      const index = args.indexOf(glob);
      expect(index).toBeGreaterThan(args.indexOf('*'));
      expect(args[index - 1]).toBe('--iglob');
    }
    expect(args).toEqual(expect.arrayContaining(['!**/.ssh/**', '!**/.aws/**', '!**/.docker/config.json', '!**/.netrc', '!secrets.json', '!*.key']));
  });

  it('searches ignored and hidden descendants only with override, excluding dependency metadata', async () => {
    await fs.writeFile(path.join(tmp, '.gitignore'), 'private/\n');
    for (const directory of ['private', '.hidden', 'node_modules', '.git']) {
      await fs.ensureDir(path.join(tmp, directory));
      await fs.writeFile(path.join(tmp, directory, 'value.txt'), 'needle\n');
    }
    const input = {pattern: 'needle', path: '.', contextLines: 0, maxMatches: 10, caseInsensitive: false};
    expect(await hazeTools.grep.execute(input, {})).toMatchObject({totalMatches: 0});
    const result = await hazeTools.grep.execute({...input, includeIgnored: true, glob: '*.txt'}, {});
    expect(result.matches.map(match => match.file).sort()).toEqual(['.hidden/value.txt', 'private/value.txt']);
  });

  it('returns structured matches and enforces a global result cap', async () => {
    await fs.writeFile(path.join(tmp, 'a.ts'), 'needle one\nneedle two\n');
    await fs.writeFile(path.join(tmp, 'b.ts'), 'needle three\nneedle four\n');
    const result = await hazeTools.grep.execute({
      pattern: 'needle',
      path: '.',
      contextLines: 0,
      maxMatches: 2,
      caseInsensitive: false,
    }, {abortSignal: undefined});
    expect(result.returnedMatches).toBe(2);
    expect(result.matches).toHaveLength(2);
    expect(result.matches[0]).toMatchObject({file: expect.any(String), line: expect.any(Number), content: expect.stringContaining('needle'), isContext: false});
    expect(result.truncated).toBe(true);
    expect(result.omittedMatches).toBeGreaterThan(0);
  });

  it('caps a repo-wide search tighter than a scoped one', async () => {
    const line = `needle ${'x'.repeat(400)}\n`;
    await fs.ensureDir(path.join(tmp, 'src'));
    for (let index = 0; index < 60; index += 1) await fs.writeFile(path.join(tmp, 'src', `f${index}.ts`), line);
    const input = {pattern: 'needle', contextLines: 0, maxMatches: 100, caseInsensitive: false};
    const broad = await hazeTools.grep.execute({...input, path: '.'}, {abortSignal: undefined}) as Record<string, unknown>;
    const scoped = await hazeTools.grep.execute({...input, path: 'src'}, {abortSignal: undefined}) as Record<string, unknown>;
    expect(JSON.stringify(broad.matches).length).toBeLessThan(13_000);
    expect(JSON.stringify(scoped.matches).length).toBeGreaterThan(20_000);
    expect(broad.omittedResultLines).toBeGreaterThan(0);
    expect(String(broad.suggestion)).toContain('broad-search character budget');
    expect(String(broad.suggestion)).toContain('readToolOutput');
  });

  it('points a name-guessing zero-match search at the graph', async () => {
    const result = await hazeTools.grep.execute({pattern: 'classifyCommandRisk', path: '.', contextLines: 0, maxMatches: 10, caseInsensitive: false}, {abortSignal: undefined});
    expect(result.totalMatches).toBe(0);
    expect(result.suggestion).toContain('graphOutline');
  });

  it('keeps context after the final match without crossing file boundaries', async () => {
    await fs.writeFile(path.join(tmp, 'a.ts'), 'before\nneedle\nafter\n');
    await fs.writeFile(path.join(tmp, 'b.ts'), 'unrelated\n');
    const result = await hazeTools.grep.execute({
      pattern: 'needle',
      path: '.',
      contextLines: 1,
      maxMatches: 10,
      caseInsensitive: false,
    }, {abortSignal: undefined});
    expect(result.matches.map(match => match.content)).toEqual(['before', 'needle', 'after']);
    expect(result.matches.every(match => match.file.endsWith('a.ts'))).toBe(true);
  });

  it('rejects directly named ignored files and directories by default', async () => {
    await fs.writeFile(path.join(tmp, '.gitignore'), 'secret.txt\nprivate/\n');
    await fs.writeFile(path.join(tmp, 'secret.txt'), 'needle\n');
    await fs.ensureDir(path.join(tmp, 'private'));
    await fs.writeFile(path.join(tmp, 'private', 'value.txt'), 'needle\n');
    const input = {pattern: 'needle', contextLines: 0, maxMatches: 10, caseInsensitive: false};
    const fileResult = await hazeTools.grep.execute({...input, path: 'secret.txt'}, {abortSignal: undefined});
    const directoryResult = await hazeTools.grep.execute({...input, path: 'private'}, {abortSignal: undefined});
    expect(fileResult).toMatchObject({ok: false, reasonCode: 'ignored_path'});
    expect(directoryResult).toMatchObject({ok: false, reasonCode: 'ignored_path'});
  });

  it('searches a directly named ignored file only with explicit override', async () => {
    await fs.writeFile(path.join(tmp, '.gitignore'), 'secret.txt\n');
    await fs.writeFile(path.join(tmp, 'secret.txt'), 'needle\n');
    const result = await hazeTools.grep.execute({pattern: 'needle', path: 'secret.txt', contextLines: 0, maxMatches: 10, caseInsensitive: false, includeIgnored: true}, {abortSignal: undefined});
    expect(result).toMatchObject({returnedMatches: 1});
  });

  describe('resolveRipgrepExecutable', () => {
    it('prefers the bundled binary when it exists', async () => {
      const bundled = path.join(tmp, 'bundled-rg');
      await fs.writeFile(bundled, '');
      expect(grepRunner.resolveRipgrepExecutable({bundledPath: bundled})).toBe(bundled);
    });

    it('falls back to rg on PATH when the bundled binary is missing', async () => {
      await fs.writeFile(path.join(tmp, 'rg'), '');
      const previousPath = process.env.PATH;
      process.env.PATH = tmp;
      try {
        expect(grepRunner.resolveRipgrepExecutable({bundledPath: path.join(tmp, 'missing-rg')})).toBe(path.join(tmp, 'rg'));
      } finally {
        process.env.PATH = previousPath;
      }
    });

    it('returns the bundled path unchanged when no system rg exists', () => {
      const missing = path.join(tmp, 'missing-rg');
      const previousPath = process.env.PATH;
      process.env.PATH = tmp;
      try {
        expect(grepRunner.resolveRipgrepExecutable({bundledPath: missing})).toBe(missing);
      } finally {
        process.env.PATH = previousPath;
      }
    });
  });
});
