import {describe, expect, it} from 'vitest';
import {buildGraphIndex, GRAPH_SCHEMA_VERSION, type CodeGraph, type GraphNode} from '../../../src/core/graph/model.js';
import {buildOutline, definitionNameFromPattern, definitionSites, searchSymbols} from '../../../src/core/graph/lookup.js';

function node(id: string, label: string, kind: GraphNode['kind'], file: string, line: number): GraphNode {
  return {id, label, kind, file, line};
}

function index() {
  const nodes = [
    node('src/widget.ts', 'widget.ts', 'file', 'src/widget.ts', 1),
    node('src/widget.ts#Widget', 'Widget', 'class', 'src/widget.ts', 3),
    node('src/widget.ts#renderWidget', 'renderWidget', 'function', 'src/widget.ts', 10),
    node('src/widget.ts#size', 'size', 'field', 'src/widget.ts', 4),
    node('src/deep/panel.ts', 'panel.ts', 'file', 'src/deep/panel.ts', 1),
    node('src/deep/panel.ts#Panel', 'Panel', 'class', 'src/deep/panel.ts', 2),
    node('tests/widget.test.ts', 'widget.test.ts', 'file', 'tests/widget.test.ts', 1),
    node('tests/widget.test.ts#Widget', 'Widget', 'function', 'tests/widget.test.ts', 7),
  ];
  const graph: CodeGraph = {
    schemaVersion: GRAPH_SCHEMA_VERSION, extractorVersion: 1, builtAt: new Date().toISOString(),
    fileCount: 3, nodes,
    edges: [
      {source: 'src/widget.ts#Widget', target: 'src/widget.ts#renderWidget', relation: 'calls', confidence: 'EXTRACTED', file: 'src/widget.ts', line: 12},
      {source: 'src/widget.ts', target: 'src/widget.ts#Widget', relation: 'defines', confidence: 'EXTRACTED', file: 'src/widget.ts', line: 3},
      {source: 'tests/widget.test.ts#Widget', target: 'src/widget.ts#Widget', relation: 'calls', confidence: 'INFERRED', file: 'tests/widget.test.ts', line: 8},
    ],
  };
  return buildGraphIndex(graph);
}

describe('graph lookup', () => {
  it('definitionSites lists source definitions before test helpers with their degree', () => {
    const hits = definitionSites(index(), 'Widget');
    expect(hits.map(hit => [hit.label, hit.kind, hit.file, hit.line])).toEqual([
      ['Widget', 'class', 'src/widget.ts', 3],
      ['Widget', 'function', 'tests/widget.test.ts', 7],
    ]);
    // Relationship degree only: the class has two callers (its `defines`
    // containment edge is not counted); the test helper has one caller.
    expect(hits.map(hit => hit.degree)).toEqual([2, 1]);
    expect(definitionSites(index(), 'Missing')).toEqual([]);
  });

  it('searchSymbols puts source before tests, then exact, prefix and substring', () => {
    const hits = searchSymbols(index(), 'widget');
    expect(hits.map(hit => hit.label)).toEqual(['Widget', 'renderWidget', 'Widget']);
    expect(searchSymbols(index(), 'widget', {kind: 'function'}).map(hit => hit.file)).toEqual(['src/widget.ts', 'tests/widget.test.ts']);
    expect(searchSymbols(index(), 'widget', {limit: 1})).toHaveLength(1);
    expect(searchSymbols(index(), '   ')).toEqual([]);
  });

  it('buildOutline maps each directory to its files and primary symbols only', () => {
    const outline = buildOutline(index());
    expect(outline.totalFiles).toBe(3);
    expect(outline.directories).toEqual([
      {path: 'src', files: 1, entries: [{file: 'src/widget.ts', symbols: ['Widget', 'renderWidget']}]},
      {path: 'src/deep', files: 1, entries: [{file: 'src/deep/panel.ts', symbols: ['Panel']}]},
      {path: 'tests', files: 1, entries: [{file: 'tests/widget.test.ts', symbols: ['Widget']}]},
    ]);
    expect(outline.truncated).toBe(false);
  });

  it('buildOutline scopes to a path and reports truncation honestly', () => {
    const scoped = buildOutline(index(), {path: './src/deep/'});
    expect(scoped.totalFiles).toBe(1);
    expect(scoped.directories.map(directory => directory.path)).toEqual(['src/deep']);

    const truncated = buildOutline(index(), {maxFilesPerDirectory: 1, maxSymbolsPerFile: 1});
    expect(truncated.truncated).toBe(true);
    expect(truncated.directories[0]?.entries[0]?.symbols).toEqual(['Widget']);
    expect(buildOutline(index(), {path: 'nowhere'}).totalFiles).toBe(0);
  });

  it('definitionNameFromPattern recognises declaration shapes and bare identifiers only', () => {
    expect(definitionNameFromPattern('function usesPatientIdleWindow')).toBe('usesPatientIdleWindow');
    expect(definitionNameFromPattern('^export async function* parse$')).toBe('parse');
    expect(definitionNameFromPattern('class Widget ')).toBe('Widget');
    expect(definitionNameFromPattern('const retryDelayMs =')).toBe('retryDelayMs');
    expect(definitionNameFromPattern('def load_config')).toBe('load_config');
    expect(definitionNameFromPattern('usesPatientIdleWindow')).toBe('usesPatientIdleWindow');
    expect(definitionNameFromPattern('Settings.error')).toBe('Settings.error');
    // Regex metacharacters mean a text search, not a definition lookup.
    expect(definitionNameFromPattern('foo|bar\\d+')).toBeUndefined();
    expect(definitionNameFromPattern('(a|b)')).toBeUndefined();
    expect(definitionNameFromPattern('foo.*bar')).toBeUndefined();
  });
});
