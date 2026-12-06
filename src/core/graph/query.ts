/**
 * Graph query engine: natural-language-ish retrieval over the code graph,
 * following the design that made graphify's retrieval outperform grep/read
 * loops on large repos —
 *
 *  - IDF-weighted exact/prefix/substring scoring over symbol labels and file
 *    paths, with coverage scaling so one incidental exact match cannot drown
 *    out multi-term matches;
 *  - one guaranteed seed per distinct *specific* query term (a collision on one
 *    term cannot starve the others). Common words and test files never earn a
 *    guaranteed seed: they only dragged unrelated nodes into every answer;
 *  - hub-damped BFS/DFS (nodes above ~p99 degree are never expanded as
 *    transit; seeds are exempt) so framework hubs don't flood the answer;
 *  - token-budgeted rendering that cuts at line boundaries and never cuts the
 *    seed block, file-first so answers read like a map.
 *
 * Haze's 4-chars-per-token heuristic sets the char budget from a token budget.
 */
import {nodeDegree, PRIMARY_SYMBOL_KINDS, type GraphEdge, type GraphIndex, type GraphNode} from './model.js';
import {isTestPath} from './analyze.js';

const QUERY_STOPWORDS = new Set([
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'does', 'did', 'is', 'are', 'was', 'were',
  'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'has', 'have', 'had',
  'the', 'and', 'but', 'not', 'for', 'from', 'with', 'into', 'that', 'this', 'these', 'those',
  'work', 'works', 'working', 'get', 'gets', 'call', 'calls', 'called', 'use', 'uses', 'used', 'using',
  'me', 'my', 'it', 'its',
  // Two-letter function words survive the length filter but match as prefixes
  // of unrelated labels ("by" -> byHash, bytes), so they are stopwords too.
  'by', 'of', 'in', 'on', 'to', 'or', 'as', 'at', 'up', 'do', 'be', 'an', 'if', 'no', 'than', 'then', 'also',
]);

const EXACT_TIER = 1000;
const PREFIX_TIER = 100;
const SUBSTRING_TIER = 1;
const PATH_TIER = 0.5;
/**
 * A term only earns a guaranteed seed when it is specific. With IDF
 * `ln(1 + nodes / (1 + df))`, 3.0 means the term appears in at most roughly 5%
 * of nodes; ordinary words like "command" or "settings" fall below it.
 */
const SEED_MIN_IDF = 3;

/** Split an identifier on camelCase, PascalCase and snake_case boundaries (`contextCompaction` → `context`, `compaction`). */
function identifierParts(token: string): string[] {
  return token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/_+/)
    .join(' ')
    .split(' ');
}

export function tokenizeQuery(question: string): string[] {
  // A pasted identifier still matches as a whole; its parts also match the
  // words it was built from.
  const tokens = question.split(/[^A-Za-z0-9_$]+/).flatMap(token => {
    // Split on the raw token: lowercasing first would erase camelCase boundaries.
    const parts = identifierParts(token).map(part => part.toLowerCase());
    const lowered = token.toLowerCase();
    return parts.length > 1 ? [lowered, ...parts] : [lowered];
  }).filter(token => token.length > 1);
  const content = tokens.filter(token => !QUERY_STOPWORDS.has(token));
  return [...new Set(content.length > 0 ? content : tokens)];
}

/** Document frequency per token over lowercased labels + file paths, for IDF weighting. */
function computeIdf(index: GraphIndex, tokens: string[]): Map<string, number> {
  const total = index.nodes.size || 1;
  const idf = new Map<string, number>();
  for (const token of tokens) {
    let df = 0;
    for (const node of index.nodes.values()) {
      const haystack = `${node.label.toLowerCase()} ${node.file.toLowerCase()}`;
      if (haystack.includes(token)) df += 1;
    }
    idf.set(token, Math.log(1 + total / (1 + df)));
  }
  return idf;
}

interface ScoredNode {
  id: string;
  score: number;
  /** Query tokens matched by this node's label (coverage numerator). */
  matched: number;
  /** True when at least one *specific* query term matched this node. */
  specific: boolean;
}

function scoreNodes(index: GraphIndex, tokens: string[], idf: Map<string, number>): {ranked: ScoredNode[]; bestByTerm: Map<string, string>} {
  const ranked: ScoredNode[] = [];
  // A term is specific when it is rare in the graph in absolute terms and rare
  // relative to the question's rarest term: in "settings persistence",
  // "settings" is common next to "persistence" and must not pick the seeds.
  const maxWeight = Math.max(0, ...tokens.map(token => idf.get(token) ?? 1));
  const specificTerm = (token: string) => (idf.get(token) ?? 1) >= Math.max(SEED_MIN_IDF, maxWeight * 0.5);
  const bestByTerm = new Map<string, {score: number; degree: number; id: string}>();
  for (const node of index.nodes.values()) {
    const label = node.label.toLowerCase();
    const filePath = node.file.toLowerCase();
    let score = 0;
    let matched = 0;
    let tiered = 0;
    let specificHit = false;
    const wantsTests = tokens.some(token => token === 'test' || token === 'tests' || token === 'testing' || token === 'spec');
    const seedEligible = !isTestPath(node.file) || wantsTests;
    for (const token of tokens) {
      const weight = idf.get(token) ?? 1;
      const substringHit = label.includes(token);
      const pathHit = filePath.includes(token);
      if (specificTerm(token) && (substringHit || pathHit)) specificHit = true;
      let tier = 0;
      if (token === label) {
        tier = EXACT_TIER * weight;
        matched += 1;
      } else if (label.startsWith(token)) {
        tier = PREFIX_TIER * weight;
        matched += 1;
      } else if (substringHit) {
        score += SUBSTRING_TIER * weight;
        matched += 1;
        // A hit at the start of a label or right after a case/underscore
        // boundary (`buildGraph` in `buildGraphIndex`, not in `paragraph`) is
        // the stronger match.
        if (label.startsWith(token) || matchesAtBoundary(label, token)) score += SUBSTRING_TIER * weight * 0.5;
      }
      if (pathHit) score += PATH_TIER * weight;
      tiered += tier;
      // Track the best node per term for the per-term seed guarantee. Ties
      // prefer the higher-degree node (the more load-bearing definition).
      const singleton = tier > 0 || substringHit || pathHit ? (tier > 0 ? tier : SUBSTRING_TIER * weight) : 0;
      if (singleton > 0 && seedEligible && specificTerm(token)) {
        const degree = nodeDegree(index, node.id);
        const current = bestByTerm.get(token);
        if (!current || singleton > current.score || (singleton === current.score && degree > current.degree)) {
          bestByTerm.set(token, {score: singleton, degree, id: node.id});
        }
      }
    }
    // Coverage scaling: a lone exact hit on one of many terms must not beat
    // nodes matching several terms (squared because exact is 10x prefix).
    if (tiered > 0 && tokens.length > 0) {
      score += tiered * (matched / tokens.length) ** 2;
    }
    // Test helpers repeat the question's words in their own names; demote them
    // unless the question itself asks about tests.
    if (score > 0 && !seedEligible) score *= 0.3;
    // A node that only matches common words ("command", "settings") is not
    // what the question is about; keep it findable but far below specific hits.
    if (score > 0 && !specificHit) score *= 0.1;
    if (score > 0) ranked.push({id: node.id, score, matched, specific: specificHit});
  }
  // Module-level values (`field`) are weak answers when a function/class/
  // method/type also matches a specific term; keep them findable, far below.
  const kindOf = (id: string) => index.nodes.get(id)?.kind ?? 'field';
  const hasPrimarySpecific = ranked.some(entry => entry.specific && PRIMARY_SYMBOL_KINDS.has(kindOf(entry.id)));
  for (const entry of ranked) {
    if (hasPrimarySpecific && kindOf(entry.id) === 'field') entry.score *= 0.3;
  }
  ranked.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return {ranked, bestByTerm: new Map([...bestByTerm].map(([token, value]) => [token, value.id]))};
}

/** Pick BFS seeds: top-scoring with a score-gap cutoff, then guarantee one seed per query term. */
export function pickSeeds(index: GraphIndex, ranked: ScoredNode[], bestByTerm: Map<string, string>, maxSeeds = 4, gapRatio = 0.15): string[] {
  if (ranked.length === 0) return [];
  let seeds: string[] = [];
  const seen = new Set<string>();
  // Nodes matching only common words are never seeds when any node matches a
  // specific term; they remain reachable through traversal.
  const specific = ranked.some(entry => entry.specific) ? ranked.filter(entry => entry.specific) : ranked;
  // Test files never seed a question that has non-test matches.
  const nonTest = specific.filter(entry => !isTestPath(index.nodes.get(entry.id)?.file ?? ''));
  const candidates = nonTest.length > 0 ? nonTest : specific;
  const top = candidates[0]!.score;
  for (const entry of candidates) {
    if (seeds.length >= maxSeeds) break;
    if (seeds.length > 0 && entry.score < top * gapRatio) break;
    const labelKey = index.nodes.get(entry.id)?.label.toLowerCase() ?? entry.id;
    if (seen.has(labelKey)) continue;
    seen.add(labelKey);
    seeds.push(entry.id);
  }
  // Per-term guarantee: an incidental exact match on one term cannot starve matches on the others.
  for (const id of bestByTerm.values()) {
    const node = index.nodes.get(id);
    if (!node || seeds.includes(id)) continue;
    const labelKey = node.label.toLowerCase();
    if (seen.has(labelKey)) continue;
    seen.add(labelKey);
    seeds.push(id);
    if (seeds.length >= maxSeeds + 4) break;
  }
  // Fields (module-level values) never seed a question that has a
  // function/class/method/type match; they stay reachable through traversal.
  const kindOf = (id: string) => index.nodes.get(id)?.kind ?? 'field';
  if (seeds.some(id => PRIMARY_SYMBOL_KINDS.has(kindOf(id)))) seeds = seeds.filter(id => kindOf(id) !== 'field');
  return seeds;
}

/** p99-degree threshold, floored at 50: nodes at/above it are transit-opaque hubs. */
export function hubThreshold(index: GraphIndex): number {
  if (index.nodes.size === 0) return 50;
  const degrees: number[] = [];
  for (const id of index.nodes.keys()) degrees.push(nodeDegree(index, id));
  degrees.sort((a, b) => a - b);
  const p99 = degrees[Math.floor(degrees.length * 0.99)] ?? 50;
  return Math.max(50, p99);
}

export interface TraversalResult {
  visited: Set<string>;
  edges: Array<{source: string; target: string}>;
}

/** Hub-damped BFS/DFS over both edge directions; records induced edges among visited nodes. */
export function traverse(index: GraphIndex, seeds: string[], depth: number, mode: 'bfs' | 'dfs' = 'bfs'): TraversalResult {
  const seedSet = new Set(seeds);
  const visited = new Set<string>(seeds);
  const edgesSeen: Array<{source: string; target: string}> = [];
  const edgeKey = new Set<string>();
  const threshold = hubThreshold(index);
  for (const seed of seeds) {
    const fileId = index.nodes.get(seed)?.file;
    if (fileId && index.nodes.has(fileId)) visited.add(fileId);
  }

  // `defines` (file contains symbol) is containment: following it turns every
  // file into a hub that pulls in all of its symbols. Each seed still gets its
  // own file listed, but traversal only follows real relationships.
  const neighborsOf = (id: string): string[] => {
    const result: string[] = [];
    for (const edge of index.out.get(id) ?? []) if (edge.relation !== 'defines') result.push(edge.target);
    for (const edge of index.in.get(id) ?? []) if (edge.relation !== 'defines') result.push(edge.source);
    return result;
  };
  const record = (from: string, to: string) => {
    const key = `${from}\u0000${to}`;
    if (!edgeKey.has(key)) {
      edgeKey.add(key);
      edgesSeen.push({source: from, target: to});
    }
  };

  if (mode === 'bfs') {
    let frontier = [...seeds];
    for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const current of frontier) {
        if (!seedSet.has(current) && nodeDegree(index, current) >= threshold) continue;
        for (const neighbor of neighborsOf(current)) {
          if (visited.has(neighbor)) continue;
          visited.add(neighbor);
          record(current, neighbor);
          next.push(neighbor);
        }
      }
      frontier = next;
    }
  } else {
    const stack: Array<{id: string; depth: number}> = seeds.map(id => ({id, depth: 0}));
    while (stack.length > 0) {
      const {id, depth: currentDepth} = stack.pop()!;
      if (visited.has(id) && !seedSet.has(id)) continue;
      if (currentDepth > depth) continue;
      visited.add(id);
      if (!seedSet.has(id) && nodeDegree(index, id) >= threshold) continue;
      for (const neighbor of neighborsOf(id)) {
        if (!visited.has(neighbor)) {
          record(id, neighbor);
          stack.push({id: neighbor, depth: currentDepth + 1});
        }
      }
    }
  }

  // Complete induced edges among visited nodes (traversals only record discovery edges).
  for (const id of [...visited].sort()) {
    for (const edge of index.out.get(id) ?? []) {
      if (edge.target !== id && visited.has(edge.target)) record(id, edge.target);
    }
  }
  return {visited, edges: edgesSeen};
}

export interface QueryResult {
  answer: string;
  truncated: boolean;
  seedCount: number;
  /** Ids of the chosen seed nodes, in seed order. */
  seedIds: string[];
  nodeCount: number;
  edgeCount: number;
}

const DEFAULT_TOKEN_BUDGET = 1500;
const MAX_TOKEN_BUDGET = 4000;
const CHARS_PER_TOKEN = 4;

/**
 * Label renderer for one answer: bare labels, except that a label shared by
 * several rendered nodes is qualified with its file's basename (`run
 * (userCommands.test.ts)`) so the reader can tell the definitions apart.
 */
type NameOf = (node: GraphNode) => string;
function nameQualifier(index: GraphIndex, ids: Iterable<string>): NameOf {
  const counts = new Map<string, number>();
  const nodes = new Map<string, GraphNode>();
  for (const id of ids) {
    const node = index.nodes.get(id);
    if (!node) continue;
    nodes.set(id, node);
    counts.set(node.label, (counts.get(node.label) ?? 0) + 1);
  }
  return (node: GraphNode) => (counts.get(node.label) ?? 0) > 1
    ? `${node.label} (${node.file.slice(node.file.lastIndexOf('/') + 1)})`
    : node.label;
}

function edgeLine(index: GraphIndex, source: string, target: string, nameOf: NameOf): string | undefined {
  const sourceNode = index.nodes.get(source);
  const targetNode = index.nodes.get(target);
  if (!sourceNode || !targetNode) return undefined;
  const first = index.out.get(source)?.find(edge => edge.target === target)
    ?? index.in.get(source)?.find(edge => edge.source === target);
  if (!first) return undefined;
  const at = first.line ? ` at ${first.file}:${first.line}` : '';
  return `EDGE ${nameOf(sourceNode)} --${first.relation} [${first.confidence}]--> ${nameOf(targetNode)}${at}`;
}

function nodeLine(index: GraphIndex, id: string, seed: boolean, nameOf: NameOf): string {
  const node = index.nodes.get(id)!;
  const community = node.community != null ? ` community=${node.community}` : '';
  return `NODE ${nameOf(node)} [${seed ? 'seed ' : ''}${node.kind} src=${node.file}:${node.line}${community}]`;
}

/** Render the traversed subgraph under a token budget; the seed block is never cut. */
export function renderSubgraph(index: GraphIndex, traversal: TraversalResult, seeds: string[], budgetTokens = DEFAULT_TOKEN_BUDGET): {answer: string; truncated: boolean} {
  const charBudget = Math.min(budgetTokens, MAX_TOKEN_BUDGET) * CHARS_PER_TOKEN;
  const seedSet = new Set(seeds);
  const dist = new Map<string, number>(seeds.map(id => [id, 0]));
  // Hop distance from seeds over both directions, for budget-cut ordering:
  // the nodes that answer the question survive the cut, hubs don't push them out.
  let frontier = [...seeds];
  let hop = 0;
  while (frontier.length > 0) {
    hop += 1;
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of index.out.get(id) ?? []) {
        if (!dist.has(edge.target) && traversal.visited.has(edge.target)) {
          dist.set(edge.target, hop);
          next.push(edge.target);
        }
      }
      for (const edge of index.in.get(id) ?? []) {
        if (!dist.has(edge.source) && traversal.visited.has(edge.source)) {
          dist.set(edge.source, hop);
          next.push(edge.source);
        }
      }
    }
    frontier = next;
  }

  const orderedNodes = [...seeds, ...[...traversal.visited]
    .filter(id => !seedSet.has(id))
    .sort((a, b) => (dist.get(a) ?? 99) - (dist.get(b) ?? 99) || nodeDegree(index, b) - nodeDegree(index, a) || a.localeCompare(b))];

  const nameOf = nameQualifier(index, orderedNodes);
  const lines: string[] = [];
  for (const id of orderedNodes) {
    if (index.nodes.has(id)) lines.push(nodeLine(index, id, seedSet.has(id), nameOf));
  }
  for (const edge of traversal.edges) {
    const line = edgeLine(index, edge.source, edge.target, nameOf);
    if (line) lines.push(line);
  }

  let output = lines.join('\n');
  if (output.length <= charBudget) return {answer: output, truncated: false};
  const cutCandidate = output.slice(0, charBudget);
  let cutAt = cutCandidate.lastIndexOf('\n');
  if (cutAt <= 0) cutAt = charBudget;
  // Never cut the seed block: extend the cut to cover it (seeds are bounded).
  const seedBlockEnd = lines.slice(0, seeds.length).reduce((sum, line) => sum + line.length + 1, 0) - 1;
  cutAt = Math.max(cutAt, Math.min(seedBlockEnd, output.length));
  output = `${output.slice(0, cutAt)}\n[… truncated; raise budget or query more specifically]`;
  return {answer: output, truncated: true};
}

/** Full question-to-subgraph pipeline. */
export function queryGraph(index: GraphIndex, question: string, options: {mode?: 'bfs' | 'dfs'; depth?: number; budgetTokens?: number} = {}): QueryResult {
  const tokens = tokenizeQuery(question);
  if (tokens.length === 0) {
    return {answer: 'No searchable terms in the question.', truncated: false, seedCount: 0, seedIds: [], nodeCount: 0, edgeCount: 0};
  }
  const idf = computeIdf(index, tokens);
  const {ranked, bestByTerm} = scoreNodes(index, tokens, idf);
  if (ranked.length === 0) {
    return {answer: `No graph nodes matched: ${tokens.join(', ')}.`, truncated: false, seedCount: 0, seedIds: [], nodeCount: 0, edgeCount: 0};
  }
  const seeds = pickSeeds(index, ranked, bestByTerm);
  const traversal = traverse(index, seeds, options.depth ?? 2, options.mode ?? 'bfs');
  const {answer, truncated} = renderSubgraph(index, traversal, seeds, options.budgetTokens);
  return {answer, truncated, seedCount: seeds.length, seedIds: seeds, nodeCount: traversal.visited.size, edgeCount: traversal.edges.length};
}

/** True when `lowered` occurs in `label` at its start or at a camelCase/underscore boundary. */
function matchesAtBoundary(label: string, lowered: string): boolean {
  const at = label.indexOf(lowered);
  if (at === 0) return true;
  if (at < 0) return false;
  return label[at - 1] === '_' || (label[at - 1] === label[at - 1].toLowerCase() && label[at] !== label[at].toLowerCase());
}

/**
 * Symbol lookup for explain/path/affected, in tiers: a lower tier is used
 * only when every higher one is empty. Exact file, then exact label, then
 * (for path-shaped queries) file paths, then label substrings, then file
 * paths again. Path tiers never return a symbol, so `fileTools.ts` names the
 * file and not a symbol inside it. `file` narrows every tier to one file
 * (exact path or basename).
 */
function candidateTiers(index: GraphIndex, query: string, file?: string): GraphNode[][] {
  const lowered = query.toLowerCase();
  const wantedFile = file?.trim().toLowerCase() || undefined;
  const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const inWantedFile = (node: GraphNode) => !wantedFile || node.file.toLowerCase() === wantedFile || basename(node.file) === wantedFile;
  const nodes = [...index.nodes.values()].filter(inWantedFile);
  const files = nodes.filter(node => node.kind === 'file');
  const symbols = nodes.filter(node => node.kind !== 'file');
  // Source before tests, then the more load-bearing definition, then a stable id order.
  const byRank = (a: GraphNode, b: GraphNode) => Number(isTestPath(a.file)) - Number(isTestPath(b.file))
    || nodeDegree(index, b.id) - nodeDegree(index, a.id)
    || a.id.localeCompare(b.id);
  // Fields never outrank a function/method/class/type in the same tier.
  const preferPrimary = (tier: GraphNode[]) => {
    const primary = tier.filter(node => PRIMARY_SYMBOL_KINDS.has(node.kind));
    return primary.length > 0 ? primary : tier;
  };
  const exactFile = files.filter(node => node.file.toLowerCase() === lowered || basename(node.file) === lowered);
  const exactLabel = preferPrimary(symbols.filter(node => node.label.toLowerCase() === lowered)).sort(byRank);
  const pathShaped = lowered.includes('/') || lowered.includes('.');
  const pathSubstring = files.filter(node => node.file.toLowerCase().includes(lowered));
  const labelSubstring = preferPrimary(symbols.filter(node => node.label.toLowerCase().includes(lowered)))
    .sort((a, b) => Number(matchesAtBoundary(b.label.toLowerCase(), lowered)) - Number(matchesAtBoundary(a.label.toLowerCase(), lowered)) || byRank(a, b));
  return pathShaped
    ? [exactFile, exactLabel, pathSubstring, labelSubstring]
    : [exactFile, exactLabel, labelSubstring, pathSubstring];
}

/** Ranked candidates for a symbol/file query: best tier first, in tier order. */
export function findNodeCandidates(index: GraphIndex, query: string, limit = 5): GraphNode[] {
  return candidateTiers(index, query).flat().slice(0, limit);
}

export interface NodeResolution {
  node: GraphNode;
  /** Up to 4 other candidates from the same (best non-empty) tier. */
  alternatives: GraphNode[];
  ambiguous: boolean;
}

/** Resolve a symbol/file query to one node and say when the name was ambiguous. Undefined when nothing matches. */
export function resolveNode(index: GraphIndex, query: string, file?: string): NodeResolution | undefined {
  const tier = candidateTiers(index, query, file).find(entries => entries.length > 0);
  if (!tier) return undefined;
  const alternatives = tier.slice(1, 5);
  return {node: tier[0]!, alternatives, ambiguous: alternatives.length > 0};
}

/** Shortest path between two nodes over the undirected projection; BFS with parent tracking. */
export function shortestPath(index: GraphIndex, from: string, to: string, maxDepth = 8): {path: string[]; edges: GraphEdge[]} | undefined {
  if (from === to) return {path: [from], edges: []};
  const parent = new Map<string, {node: string; edge: GraphEdge}>();
  const visited = new Set<string>([from]);
  let frontier = [from];
  let depth = 0;
  while (frontier.length > 0 && depth < maxDepth) {
    depth += 1;
    const next: string[] = [];
    for (const current of frontier) {
      const steps: Array<{neighbor: string; edge: GraphEdge}> = [];
      for (const edge of index.out.get(current) ?? []) steps.push({neighbor: edge.target, edge});
      for (const edge of index.in.get(current) ?? []) steps.push({neighbor: edge.source, edge});
      for (const step of steps) {
        if (visited.has(step.neighbor)) continue;
        visited.add(step.neighbor);
        parent.set(step.neighbor, {node: current, edge: step.edge});
        if (step.neighbor === to) {
          const path = [to];
          const edges: GraphEdge[] = [];
          let cursor = to;
          while (cursor !== from) {
            const link = parent.get(cursor)!;
            edges.unshift(link.edge);
            cursor = link.node;
            path.unshift(cursor);
          }
          return {path, edges};
        }
        next.push(step.neighbor);
      }
    }
    frontier = next;
  }
  return undefined;
}

/** Render a path result: one line per hop with relation and confidence. */
export function renderPath(index: GraphIndex, result: {path: string[]; edges: GraphEdge[]}): string {
  const nameOf = nameQualifier(index, result.path);
  const lines: string[] = [];
  for (const [position, edge] of result.edges.entries()) {
    const fromNode = index.nodes.get(result.path[position]);
    const toNode = index.nodes.get(result.path[position + 1]);
    if (!fromNode || !toNode) continue;
    const at = edge.line ? ` at ${edge.file}:${edge.line}` : '';
    lines.push(`${nameOf(fromNode)} (${fromNode.kind} ${fromNode.file}) --${edge.relation} [${edge.confidence}]--> ${nameOf(toNode)}${at}`);
  }
  return lines.length > 0 ? lines.join('\n') : `${index.nodes.get(result.path[0])?.label ?? result.path[0]} (same node)`;
}
