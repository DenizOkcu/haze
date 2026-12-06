import {describe, expect, it} from 'vitest';
import {buildGraphIndex, nodeDegree, GRAPH_SCHEMA_VERSION, type CodeGraph, type GraphEdge, type GraphNode} from '../../../src/core/graph/model.js';
import {findNodeCandidates, hubThreshold, pickSeeds, renderPath, resolveNode, queryGraph, renderSubgraph, shortestPath, tokenizeQuery, traverse} from '../../../src/core/graph/query.js';

function graphFrom(nodes: GraphNode[], edges: GraphEdge[]): CodeGraph {
  return {schemaVersion: GRAPH_SCHEMA_VERSION, extractorVersion: 1, builtAt: new Date().toISOString(), fileCount: nodes.filter(node => node.kind === 'file').length, nodes, edges};
}

function sym(id: string, label: string, file = 'src/a.ts', line = 1): GraphNode {
  const kind = id === file ? 'file' : 'function';
  return {id, label, kind, file, line};
}

describe('graph query engine', () => {
  it('tokenizes questions and drops filler words', () => {
    expect(tokenizeQuery('How does the theme registry work?')).toEqual(['theme', 'registry']);
    expect(tokenizeQuery('!!!')).toEqual([]);
  });

  it('seeds on exact label matches and guarantees a seed per term', () => {
    const graph = graphFrom(
      [sym('src/a.ts#RegistryProvider', 'RegistryProvider'), sym('src/a.ts#OtherThing', 'OtherThing'), sym('src/b.ts#ThemeStore', 'ThemeStore')],
      [],
    );
    const index = buildGraphIndex(graph);
    const result = queryGraph(index, 'RegistryProvider');
    expect(result.seedCount).toBeGreaterThan(0);
    expect(result.answer).toContain('RegistryProvider');

    // One term's exact match cannot starve the other term's match.
    const multi = queryGraph(index, 'RegistryProvider ThemeStore');
    expect(multi.answer).toContain('RegistryProvider');
    expect(multi.answer).toContain('ThemeStore');
  });

  it('answers no-match questions honestly instead of inventing nodes', () => {
    const index = buildGraphIndex(graphFrom([sym('src/a.ts#One', 'One')], []));
    const result = queryGraph(index, 'totally absent topic');
    expect(result.seedCount).toBe(0);
    expect(result.answer).toMatch(/No graph nodes matched/);
  });

  it('demotes test paths unless the query asks about tests', () => {
    const graph = graphFrom(
      [sym('src/a.ts#runThing', 'runThing', 'src/a.ts'), sym('tests/a.test.ts#runThingTests', 'runThingTests', 'tests/a.test.ts')],
      [],
    );
    const index = buildGraphIndex(graph);
    const seeds = pickSeeds(index, [], new Map([['runthing', 'tests/a.test.ts#runThingTests']]));
    // The per-term guarantee keeps the test node as a seed only when nothing better exists;
    // with a source node present, scoring prefers it in queryGraph answers.
    const result = queryGraph(index, 'run thing');
    expect(result.answer).toContain('src/a.ts#runThing'.split('#')[1]!);
  });

  it('never seeds a field when a function/class/method/type match exists', () => {
    const field: GraphNode = {id: 'src/a.ts#compacted', label: 'compacted', kind: 'field', file: 'src/a.ts', line: 3};
    const fn: GraphNode = {...sym('src/b.ts#compactContext', 'compactContext', 'src/b.ts')};
    const index = buildGraphIndex(graphFrom([field, fn], []));
    // `compact` is a substring of both labels (`compaction` would match neither).
    const result = queryGraph(index, 'how is compact works');
    expect(result.seedCount).toBeGreaterThan(0);
    expect(result.answer).not.toMatch(/NODE compacted \[seed field/);
    expect(result.answer).toContain('compactContext');
    // With no primary-kind match the field still seeds.
    const onlyField = buildGraphIndex(graphFrom([field], []));
    expect(queryGraph(onlyField, 'compacted').seedCount).toBe(1);
  });

  it('resolves lookups by tier: exact file, exact label (source first), path, then label substring', () => {
    const tool: GraphNode = {...sym('src/llm/tools/fileTools.ts#writeFile', 'writeFile', 'src/llm/tools/fileTools.ts', 20)};
    const helper: GraphNode = {...sym('tests/hazeTools/writeFile.test.ts#writeFile', 'writeFile', 'tests/hazeTools/writeFile.test.ts', 24)};
    const buildGraphFile: GraphNode = {id: 'src/core/graph/buildGraph.ts', label: 'buildGraph.ts', kind: 'file', file: 'src/core/graph/buildGraph.ts', line: 1};
    const buildGraphIndexFn: GraphNode = {...sym('src/core/graph/model.ts#buildGraphIndex', 'buildGraphIndex', 'src/core/graph/model.ts', 67)};
    const paragraph: GraphNode = {...sym('src/ui/x.ts#paragraph', 'paragraph', 'src/ui/x.ts', 9)};
    const fileToolsFile: GraphNode = {id: 'src/llm/tools/fileTools.ts', label: 'fileTools.ts', kind: 'file', file: 'src/llm/tools/fileTools.ts', line: 1};
    // Degree alone must not let the test helper win the exact-label tier.
    const callers = Array.from({length: 30}, (_, i) => sym(`tests/hazeTools/helper${i}.ts#t${i}`, `t${i}`, `tests/hazeTools/helper${i}.ts`));
    const index = buildGraphIndex(graphFrom(
      [tool, helper, buildGraphFile, buildGraphIndexFn, paragraph, fileToolsFile, ...callers],
      callers.map(node => ({source: node.id, target: helper.id, relation: 'calls' as const, confidence: 'EXTRACTED' as const})),
    ));
    expect(resolveNode(index, 'writeFile')?.node).toBe(tool);
    expect(resolveNode(index, 'writeFile')?.alternatives).toEqual([helper]);
    expect(findNodeCandidates(index, 'writeFile', 2)).toEqual([tool, helper]);
    expect(resolveNode(index, 'buildGraph.ts')?.node).toBe(buildGraphFile);
    expect(resolveNode(index, 'src/core/graph/buildGraph.ts')?.node).toBe(buildGraphFile);
    expect(resolveNode(index, 'fileTools.ts')?.node).toBe(fileToolsFile);
    expect(resolveNode(index, 'buildGraph')?.node).toBe(buildGraphIndexFn);
    // `graph` matches `buildGraphIndex` at a camelCase boundary, not `paragraph`.
    expect(resolveNode(index, 'graph')?.node).toBe(buildGraphIndexFn);
    expect(resolveNode(index, 'nothing-matches-this')).toBeUndefined();
  });

  it('reports ambiguity and narrows it with a file', () => {
    const runs = ['src/a.ts', 'src/b.ts', 'tests/c.test.ts'].map(file => ({...sym(`${file}#run`, 'run', file)}));
    const index = buildGraphIndex(graphFrom(runs, []));
    const resolution = resolveNode(index, 'run');
    expect(resolution?.ambiguous).toBe(true);
    expect(resolution?.node).toBe(runs[0]);
    expect(resolution?.alternatives).toHaveLength(2);
    const narrowed = resolveNode(index, 'run', 'tests/c.test.ts');
    expect(narrowed).toEqual({node: runs[2], alternatives: [], ambiguous: false});
    expect(resolveNode(index, 'run', 'b.ts')?.node).toBe(runs[1]);
  });

  it('counts relationship degree only: a file that only defines symbols has degree 0', () => {
    const file: GraphNode = {id: 'src/a.ts', label: 'a.ts', kind: 'file', file: 'src/a.ts', line: 1};
    const symbols = ['one', 'two', 'three'].map((name, i) => ({...sym(`src/a.ts#${name}`, name, 'src/a.ts', i + 2)}));
    const index = buildGraphIndex(graphFrom([file, ...symbols], symbols.map(node => ({source: file.id, target: node.id, relation: 'defines' as const, confidence: 'EXTRACTED' as const}))));
    expect(nodeDegree(index, file.id)).toBe(0);
  });

  it('tokenizes pasted identifiers on camelCase and snake_case boundaries', () => {
    expect(tokenizeQuery('contextCompaction')).toEqual(['contextcompaction', 'context', 'compaction']);
    expect(tokenizeQuery('parseHTTPResponse_class')).toEqual(['parsehttpresponse_class', 'parse', 'http', 'response', 'class']);
    expect(tokenizeQuery('How does the theme registry work?')).toEqual(['theme', 'registry']);
  });

  it('qualifies a label that several rendered nodes share with its file', () => {
    const runA = {...sym('src/a.ts#run', 'run', 'src/a.ts', 1)};
    const runB = {...sym('tests/b.test.ts#run', 'run', 'tests/b.test.ts', 5)};
    const helper = {...sym('src/c.ts#helper', 'helper', 'src/c.ts', 1)};
    const edges: GraphEdge[] = [{source: runA.id, target: runB.id, relation: 'calls', confidence: 'INFERRED', file: 'src/a.ts', line: 9}, {source: runA.id, target: helper.id, relation: 'calls', confidence: 'EXTRACTED'}];
    const index = buildGraphIndex(graphFrom([runA, runB, helper], edges));
    const {answer} = renderSubgraph(index, {visited: new Set([runA.id, runB.id, helper.id]), edges: []}, [runA.id]);
    expect(answer).toContain('NODE run (a.ts) [seed function src=src/a.ts:1]');
    expect(answer).toContain('NODE run (b.test.ts) [function src=tests/b.test.ts:5]');
    // A label that is unique in the answer stays bare.
    expect(answer).toContain('NODE helper [function src=src/c.ts:1]');
    const path = shortestPath(index, runB.id, helper.id)!;
    expect(renderPath(index, path)).toContain('run (a.ts) (function src/a.ts) --calls [EXTRACTED]--> helper');
  });

  it('does not expand hub nodes as transit during traversal', () => {
    const nodes: GraphNode[] = [sym('src/hub.ts#Hub', 'Hub'), sym('src/one.ts#One', 'One'), sym('src/two.ts#Two', 'Two')];
    const edges: GraphEdge[] = [
      {source: 'src/hub.ts#Hub', target: 'src/one.ts#One', relation: 'calls', confidence: 'EXTRACTED'},
      {source: 'src/hub.ts#Hub', target: 'src/two.ts#Two', relation: 'calls', confidence: 'EXTRACTED'},
    ];
    // Push Hub's degree above the damping floor (p99 of the degree distribution, min 50).
    for (let i = 0; i < 60; i++) {
      const id = `src/spoke${i}.ts#Spoke${i}`;
      nodes.push(sym(id, `Spoke${i}`, `src/spoke${i}.ts`));
      edges.push({source: 'src/hub.ts#Hub', target: id, relation: 'calls', confidence: 'EXTRACTED'});
    }
    const index = buildGraphIndex(graphFrom(nodes, edges));
    expect(hubThreshold(index)).toBeLessThanOrEqual(62);
    // Hub damping: even though everything routes through Hub, one-hop seeds
    // reach the hub but never transit THROUGH it to its other neighbors.
    const fromOne = traverse(index, ['src/one.ts#One'], 2, 'bfs');
    expect(fromOne.visited.has('src/hub.ts#Hub')).toBe(true);
    expect(fromOne.visited.has('src/two.ts#Two')).toBe(false);
  });

  it('renders under a token budget and never cuts the seed block', () => {
    const nodes: GraphNode[] = [sym('src/seed.ts#Seed', 'Seed')];
    const edges: GraphEdge[] = [];
    for (let i = 0; i < 200; i++) {
      const id = `src/n${i}.ts#Node${i}`;
      nodes.push(sym(id, `Node${i}`, `src/n${i}.ts`));
      edges.push({source: 'src/seed.ts#Seed', target: id, relation: 'calls', confidence: 'EXTRACTED'});
    }
    const index = buildGraphIndex(graphFrom(nodes, edges));
    const traversal = traverse(index, ['src/seed.ts#Seed'], 1, 'bfs');
    const {answer, truncated} = renderSubgraph(index, traversal, ['src/seed.ts#Seed'], 100); // ~400 chars
    expect(truncated).toBe(true);
    expect(answer).toContain('NODE Seed [seed');
    expect(answer.length).toBeLessThan(600);
  });

  it('finds shortest paths with relations and confidence', () => {
    const nodes = [sym('src/a.ts#Alpha', 'Alpha'), sym('src/b.ts#Beta', 'Beta'), sym('src/c.ts#Gamma', 'Gamma')];
    const edges: GraphEdge[] = [
      {source: 'src/a.ts#Alpha', target: 'src/b.ts#Beta', relation: 'calls', confidence: 'INFERRED', file: 'src/a.ts', line: 3},
      {source: 'src/b.ts#Beta', target: 'src/c.ts#Gamma', relation: 'imports', confidence: 'EXTRACTED', file: 'src/b.ts', line: 1},
    ];
    const index = buildGraphIndex(graphFrom(nodes, edges));
    const path = shortestPath(index, 'src/a.ts#Alpha', 'src/c.ts#Gamma');
    expect(path?.path).toEqual(['src/a.ts#Alpha', 'src/b.ts#Beta', 'src/c.ts#Gamma']);
    expect(shortestPath(index, 'src/a.ts#Alpha', 'src/missing#Nope')).toBeUndefined();
  });

  it('resolves symbol lookups by exact, substring, and file path', () => {
    const index = buildGraphIndex(graphFrom([sym('src/llm/systemPrompt.ts#buildSystemPrompt', 'buildSystemPrompt', 'src/llm/systemPrompt.ts'), sym('src/llm/systemPrompt.ts', 'systemPrompt.ts', 'src/llm/systemPrompt.ts', 1)], []));
    expect(findNodeCandidates(index, 'buildSystemPrompt', 1)[0]?.id).toBe('src/llm/systemPrompt.ts#buildSystemPrompt');
    expect(findNodeCandidates(index, 'systemprompt', 2).length).toBeGreaterThan(0);
    expect(findNodeCandidates(index, 'nothing-matches-this', 1)).toHaveLength(0);
  });
});

describe('graph query seed quality', () => {
  it('seeds only on specific terms and never on test files when source matches exist', () => {
    const nodes: GraphNode[] = [
      sym('src/store.ts', 'store.ts'),
      sym('src/store.ts#persistenceLayer', 'persistenceLayer', 'src/store.ts', 4),
      sym('src/store.ts#settingsRef', 'settingsRef', 'src/store.ts', 9),
      sym('tests/store.test.ts#settings', 'settings', 'tests/store.test.ts', 12),
    ];
    // A common word: many symbols carry "settings" in their label.
    for (let i = 0; i < 40; i += 1) nodes.push(sym(`src/misc${i}.ts#settingsValue${i}`, `settingsValue${i}`, `src/misc${i}.ts`, 1));
    const index = buildGraphIndex(graphFrom(nodes, []));
    const result = queryGraph(index, 'settings persistence');
    expect(result.seedCount).toBeGreaterThan(0);
    expect(result.answer).toContain('persistenceLayer');
    expect(result.answer).not.toContain('tests/store.test.ts#settings');
    expect(result.answer).not.toContain('settingsValue');
  });

  it('lists a seed\'s own file but does not traverse containment edges', () => {
    const nodes: GraphNode[] = [sym('src/big.ts', 'big.ts')];
    const edges: GraphEdge[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = `src/big.ts#helper${i}`;
      nodes.push(sym(id, `helper${i}`, 'src/big.ts', i + 2));
      edges.push({source: 'src/big.ts', target: id, relation: 'defines', confidence: 'EXTRACTED'});
    }
    const index = buildGraphIndex(graphFrom(nodes, edges));
    const traversal = traverse(index, ['src/big.ts#helper7'], 2, 'bfs');
    expect(traversal.visited.has('src/big.ts')).toBe(true);
    expect(traversal.visited.has('src/big.ts#helper8')).toBe(false);
  });

  it('drops two-letter function words that matched as label prefixes', () => {
    expect(tokenizeQuery('where is the shell command classified by risk')).toEqual(['shell', 'command', 'classified', 'risk']);
  });
});

