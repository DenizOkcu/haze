/**
 * The code-graph tool set (`graphQuery`, `graphExplain`, `graphPath`,
 * `graphAffected`, `graphSearch`, `graphOutline`, `graphRebuild`) over the persistent workspace symbol graph
 * built by `core/graph`.
 *
 * The graph is a deterministic AST-derived map of the codebase: querying it
 * is cheap and bounded, edges carry EXTRACTED/INFERRED confidence, and every
 * result annotates staleness so the model knows when the map lags the working
 * tree. Graph output is orientation and retrieval — never validation
 * evidence.
 */
import {tool, type ToolSet} from 'ai';
import {z} from 'zod';
import {workspaceRoot} from '../../utils/path.js';
import {buildGraphIndex, nodeDegree, type GraphEdge, type GraphIndex, type GraphNode} from '../../core/graph/model.js';
import {graphStatus, graphStoreFor} from '../../core/graph/store.js';
import {findNodeCandidates, queryGraph, renderPath, resolveNode, shortestPath} from '../../core/graph/query.js';
import {affectedBySymbol, isTestPath} from '../../core/graph/analyze.js';
import {buildWorkspaceGraph, ensureGraphInBackground, graphBuildStatus} from '../../core/graph/buildGraph.js';
import {buildOutline, searchSymbols} from '../../core/graph/lookup.js';

type GraphLoad =
  | {ok: true; index: GraphIndex; stale: boolean; refresh?: {error: string}}
  | {ok: false; error: string; reasonCode: 'graph_not_built' | 'graph_unavailable'; suggestedNextStep: string};

/**
 * Bring the stored graph up to date, index it, and report any remaining
 * staleness. Every graph call refreshes first: an incremental build that joins
 * the startup build while it is still running and, on an unchanged tree, only
 * pays the workspace walk. A refresh that fails falls back to the stored graph.
 */
async function loadGraphIndex(): Promise<GraphLoad> {
  const store = graphStoreFor(workspaceRoot());
  try {
    const refreshed = await ensureGraphInBackground();
    const status = await graphStatus(store);
    if (!status.exists) {
      return {
        ok: false,
        reasonCode: 'graph_not_built',
        error: 'No code graph for this workspace yet.',
        suggestedNextStep: 'Call graphRebuild first (deterministic tree-sitter extraction, no LLM cost, incremental on later runs), or ask the user to run /graph.',
      };
    }
    if (!status.graph) throw new Error('graph.json disappeared between reads');
    // `undefined` means this call's refresh failed; say so instead of
    // reporting the lag as "files changed while this call refreshed".
    const build = refreshed === undefined ? graphBuildStatus() : undefined;
    return {ok: true, index: buildGraphIndex(status.graph), stale: status.stale, ...(build && !build.ok ? {refresh: {error: build.error ?? 'unknown error'}} : {})};
  } catch (error) {
    return {
      ok: false,
      reasonCode: 'graph_unavailable',
      error: error instanceof Error ? error.message : String(error),
      suggestedNextStep: 'The stored code graph is unreadable. Call graphRebuild to recreate it.',
    };
  }
}

/** Attach graph stats + staleness to a tool result; a stale map must announce itself. */
function graphMeta(loaded: {index: GraphIndex; stale: boolean; refresh?: {error: string}}) {
  if (loaded.refresh) {
    const shrinkGuard = loaded.refresh.error.includes('Refusing to shrink');
    return {
      refresh: {ok: false, error: loaded.refresh.error},
      note: `The graph could not be refreshed: ${loaded.refresh.error} Results are from the stored graph (built ${loaded.index.graph.builtAt}).${shrinkGuard ? ' Run graphRebuild with force if the file loss is intentional.' : ''}`,
      graph: {nodes: loaded.index.graph.nodes.length, edges: loaded.index.graph.edges.length, builtAt: loaded.index.graph.builtAt, stale: loaded.stale},
    };
  }
  return {
    refresh: {ok: true},
    graph: {nodes: loaded.index.graph.nodes.length, edges: loaded.index.graph.edges.length, builtAt: loaded.index.graph.builtAt, stale: loaded.stale},
    // The refresh above succeeded, so remaining staleness means files changed
    // during or after it: say what that implies instead of a bare flag.
    ...(loaded.stale ? {staleNote: 'Files changed while this call refreshed the graph; line numbers may be off. Confirm them with readFile before reporting them.'} : {}),
  };
}

function candidateList(index: GraphIndex, query: string): string | undefined {
  const candidates = findNodeCandidates(index, query, 4);
  if (candidates.length === 0) return undefined;
  return candidates.map(node => `${node.label} (${node.kind} ${node.file}:${node.line})`).join('\n');
}

const FILE_INPUT = z.string().min(1).optional().describe('Workspace-relative file path or basename to pick one of several same-named symbols');

/** Ambiguity is information, not a failure: name the chosen node's rivals and how to pick another. */
interface AmbiguityNote {
  note: string;
  alternatives: Array<{label: string; kind: GraphNode['kind']; file: string; line: number}>;
}
function ambiguityNote(query: string, resolution: {alternatives: GraphNode[]; ambiguous: boolean}): Partial<AmbiguityNote> {
  if (!resolution.ambiguous) return {};
  const total = resolution.alternatives.length + 1;
  return {
    note: `"${query}" matches ${total} symbols; showing the highest-ranked one. Pass file to pick another; graphSearch lists all matches.`,
    alternatives: resolution.alternatives.map(node => ({label: node.label, kind: node.kind, file: node.file, line: node.line})),
  };
}


function graphNotBuilt(toolName: string, loaded: Extract<GraphLoad, {ok: false}>) {
  return {ok: false, toolName, error: loaded.error, reasonCode: loaded.reasonCode, recoverable: true, suggestedNextStep: loaded.suggestedNextStep};
}

export const graphTools: ToolSet = {
  graphQuery: tool({
    description: 'Query the persistent workspace code graph with a natural-language question (architecture, relationships, "where does X live", "what surrounds Y"). Returns a token-budgeted subgraph; prefer this over grep loops for orientation on large codebases. Edges carry EXTRACTED/INFERRED confidence. Read-only.',
    inputSchema: z.object({
      question: z.string().min(1).describe('Question or topic, e.g. "how is context compacted" or "theme registry"'),
      mode: z.enum(['bfs', 'dfs']).default('bfs').describe('bfs explores broadly around matches; dfs follows one chain deeply'),
      depth: z.number().int().min(1).max(4).default(2).describe('Traversal hops from matched nodes'),
      budgetTokens: z.number().int().min(200).max(4000).default(1500).describe('Answer token budget'),
    }),
    execute: async ({question, mode, depth, budgetTokens}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphQuery', loaded);
      try {
        const result = queryGraph(loaded.index, question, {mode, depth, budgetTokens});
        if (result.seedCount === 0) {
          return {ok: true, toolName: 'graphQuery', question, answer: result.answer, hint: 'No graph nodes matched. Try different terms, grep for the exact string, or graphRebuild if the codebase changed.', ...graphMeta(loaded)};
        }
        const seedNodes = result.seedIds.map(id => loaded.index.nodes.get(id)!);
        const weakSeeds = seedNodes.length > 0 && seedNodes.every(node => node.kind === 'field' || isTestPath(node.file));
        return {
          ok: true,
          toolName: 'graphQuery',
          question,
          mode,
          answer: result.answer,
          truncated: result.truncated,
          seedCount: result.seedCount,
          seeds: seedNodes.map(node => ({label: node.label, kind: node.kind, file: node.file, line: node.line})),
          nodes: result.nodeCount,
          edges: result.edgeCount,
          ...(weakSeeds ? {hint: 'Seeds are weak matches. Try the exact symbol name (graphSearch) or a directory (graphOutline).'} : {}),
          ...graphMeta(loaded),
        };
      } catch (error) {
        return {ok: false, toolName: 'graphQuery', error: error instanceof Error ? error.message : String(error), recoverable: true, suggestedNextStep: 'Retry with a simpler question, or rebuild the graph with graphRebuild.'};
      }

    },
  }),

  graphExplain: tool({
    description: 'Explain one symbol or file from the code graph: definition site, community, degree, and its neighbors grouped by relation (calls, imports, inherits). Read-only.',
    inputSchema: z.object({
      symbol: z.string().min(1).describe('Symbol name or file path'),
      file: FILE_INPUT,
    }),
    execute: async ({symbol, file}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphExplain', loaded);
      const resolution = resolveNode(loaded.index, symbol, file);
      if (!resolution) {
        return {ok: true, toolName: 'graphExplain', symbol, error: `No graph node matches "${symbol}".`, hint: 'Try grep for discovery, or graphRebuild if the codebase changed.', ...graphMeta(loaded)};
      }
      const node = resolution.node;
      const index = loaded.index;
      // `defines` (file contains symbol) is containment, not a relationship a
      // reader can act on; it made up most of every symbol's incoming list.
      const describe = (edges: GraphEdge[], direction: 'out' | 'in') => edges.filter(edge => edge.relation !== 'defines').map(edge => {
        const other = index.nodes.get(direction === 'out' ? edge.target : edge.source);
        const at = edge.line ? ` (${edge.file}:${edge.line})` : '';
        return other ? `${edge.relation} [${edge.confidence}] ${other.label} (${other.kind} ${other.file}:${other.line})${at}` : undefined;
      }).filter((line): line is string => line != null);
      return {
        ok: true,
        toolName: 'graphExplain',
        symbol,
        node: {label: node.label, kind: node.kind, file: node.file, line: node.line, ...(node.community != null ? {community: node.community} : {})},
        // Relationship degree, matching the lists below (which omit containment).
        degree: nodeDegree(index, node.id),
        outgoing: describe((index.out.get(node.id) ?? []).slice(0, 12), 'out'),
        incoming: describe((index.in.get(node.id) ?? []).slice(0, 12), 'in'),
        ...ambiguityNote(symbol, resolution),
        ...graphMeta(loaded),
      };
    },
  }),

  graphPath: tool({
    description: 'Trace the shortest relationship path between two symbols/files in the code graph, hop by hop with relations and confidence. Answers "how does a request get from A to B". Read-only.',
    inputSchema: z.object({
      from: z.string().min(1).describe('Starting symbol name or file path'),
      to: z.string().min(1).describe('Target symbol name or file path'),
      fromFile: FILE_INPUT,
      toFile: FILE_INPUT,
    }),
    execute: async ({from, to, fromFile, toFile}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphPath', loaded);
      const fromResolution = resolveNode(loaded.index, from, fromFile);
      const toResolution = resolveNode(loaded.index, to, toFile);
      const fromNode = fromResolution?.node;
      const toNode = toResolution?.node;
      if (!fromNode || !toNode) {
        return {ok: true, toolName: 'graphPath', from, to, error: `No graph node matches ${!fromNode ? `"${from}"` : ''}${!fromNode && !toNode ? ' or ' : ''}${!toNode ? `"${to}"` : ''}.`, hint: !fromNode ? candidateList(loaded.index, from) : candidateList(loaded.index, to), ...graphMeta(loaded)};
      }
      const path = shortestPath(loaded.index, fromNode.id, toNode.id);
      if (!path) {
        return {ok: true, toolName: 'graphPath', from, to, error: `No path found between ${fromNode.label} and ${toNode.label} within 8 hops.`, ...graphMeta(loaded)};
      }
      // Either endpoint may be ambiguous; label each note and alternative with its endpoint.
      const ambiguities = ([['from', from, fromResolution], ['to', to, toResolution]] as const)
        .map(([endpoint, query, resolution]) => ({endpoint, note: ambiguityNote(query, resolution)}))
        .filter(entry => entry.note.note != null);
      return {
        ok: true, toolName: 'graphPath', from: fromNode.label, to: toNode.label, hops: path.edges.length, answer: renderPath(loaded.index, path),
        ...(ambiguities.length > 0 ? {
          notes: ambiguities.map(entry => `${entry.endpoint}: ${entry.note.note}`),
          alternatives: ambiguities.flatMap(entry => (entry.note.alternatives ?? []).map(alternative => ({endpoint: entry.endpoint, ...alternative}))),
        } : {}),
        ...graphMeta(loaded),
      };
    },
  }),

  graphAffected: tool({
    description: 'Reverse blast radius of a symbol: who calls/inherits/imports it, transitively, with relation sites. Use before risky edits and to choose which files/tests a change should cover. Advisory context only — never validation evidence. Read-only.',
    inputSchema: z.object({
      symbol: z.string().min(1).describe('Symbol name or file path'),
      maxDepth: z.number().int().min(1).max(5).default(3).describe('How many call/import hops to follow back'),
      file: FILE_INPUT,
    }),
    execute: async ({symbol, maxDepth, file}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphAffected', loaded);
      const resolution = resolveNode(loaded.index, symbol, file);
      if (!resolution) {
        return {ok: true, toolName: 'graphAffected', symbol, error: `No graph node matches "${symbol}".`, hint: candidateList(loaded.index, symbol), ...graphMeta(loaded)};
      }
      const affected = affectedBySymbol(loaded.index, resolution.node.id, maxDepth);
      return {
        ok: true,
        toolName: 'graphAffected',
        symbol,
        affected: affected.map(entry => ({
          depth: entry.depth, kind: entry.kind, label: entry.label, file: entry.file,
          via: `${entry.viaRelation} [${entry.confidence}] at ${entry.viaFile}:${entry.viaLine ?? '?'}`,
        })),
        ...(affected.length === 0 ? {hint: 'No reverse relationships recorded. Dynamic dispatch and untyped call sites are invisible to the graph; treat this as a floor, not a ceiling.'} : {caveat: 'Dynamic dispatch and untyped call sites are invisible; treat this as a floor.'}),
        ...ambiguityNote(symbol, resolution),
        ...graphMeta(loaded),
      };
    },
  }),

  graphSearch: tool({
    description: 'Find symbols by name in the workspace code graph: exact matches first, then prefixes and substrings, each with kind, definition file:line and relation count. Use instead of grep to locate a function, class, method or type you know the name of; filter by kind to separate a definition from same-named fields. Read-only.',
    inputSchema: z.object({
      query: z.string().min(1).describe('Symbol name or name fragment, e.g. "usesPatientIdleWindow" or "Classifier"'),
      kind: z.enum(['function', 'class', 'method', 'type', 'field']).optional().describe('Restrict to one symbol kind'),
      limit: z.number().int().min(1).max(50).default(20).describe('Maximum matches'),
    }),
    execute: async ({query, kind, limit}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphSearch', loaded);
      try {
        const matches = searchSymbols(loaded.index, query, {kind, limit});
        return {
          ok: true,
          toolName: 'graphSearch',
          query,
          matches,
          truncated: matches.length >= limit,
          ...(matches.length === 0 ? {hint: 'No indexed symbol matches. The name may live in an unsupported language, a vendored or bundled file, or a file changed since the last build; fall back to grep.'} : {}),
          ...graphMeta(loaded),
        };
      } catch (error) {
        return {ok: false, toolName: 'graphSearch', error: error instanceof Error ? error.message : String(error), recoverable: true, suggestedNextStep: 'Retry with a shorter name fragment, or use grep.'};
      }
    },
  }),

  graphOutline: tool({
    description: 'Map a directory of the workspace from the code graph: each subdirectory with its source files and the classes, functions, methods and types they define. Use instead of listFiles plus readFile for orientation — it shows what each file contains in one call. Read-only.',
    inputSchema: z.object({
      path: z.string().default('.').describe('Directory path relative to the workspace; defaults to the workspace root'),
      maxDirectories: z.number().int().min(1).max(100).default(40).describe('Maximum subdirectories to return'),
      maxFilesPerDirectory: z.number().int().min(1).max(50).default(12).describe('Maximum files listed per directory; raise when truncated'),
      maxSymbolsPerFile: z.number().int().min(1).max(30).default(6).describe('Maximum symbols listed per file; raise when truncated'),
    }),
    execute: async ({path: dirPath, maxDirectories, maxFilesPerDirectory, maxSymbolsPerFile}) => {
      const loaded = await loadGraphIndex();
      if (!loaded.ok) return graphNotBuilt('graphOutline', loaded);
      try {
        const outline = buildOutline(loaded.index, {path: dirPath, maxDirectories, maxFilesPerDirectory, maxSymbolsPerFile});
        return {
          ok: true,
          toolName: 'graphOutline',
          path: dirPath,
          ...outline,
          ...(outline.totalFiles === 0 ? {hint: 'No indexed source files under this path. It may be unsupported, vendored or bundled; fall back to listFiles.'} : {}),
          ...graphMeta(loaded),
        };
      } catch (error) {
        return {ok: false, toolName: 'graphOutline', error: error instanceof Error ? error.message : String(error), recoverable: true, suggestedNextStep: 'Retry with the workspace root ("."), or use listFiles.'};
      }
    },
  }),

  graphRebuild: tool({
    description: 'Rebuild the workspace code graph now and report its size (deterministic tree-sitter extraction, no LLM cost). Rarely needed: the graph is built when haze starts and every graph call refreshes it incrementally first. Use only when a graph answer looks wrong or incomplete, or after a large refactor.',
    inputSchema: z.object({
      force: z.boolean().default(false).describe('Force a full rebuild even when the graph looks healthy (e.g. after mass file deletion)'),
    }),
    execute: async ({force}) => {
      try {
        const result = await buildWorkspaceGraph({force});
        if (result.graph.nodes.length === 0) {
          return {ok: true, toolName: 'graphRebuild', files: 0, nodes: 0, edges: 0, note: 'No supported source files found in the workspace (js/ts, python, go, rust, java, c/c++, c#, ruby, php, kotlin, lua, bash). Nothing to map.'};
        }
        return {
          ok: true,
          toolName: 'graphRebuild',
          files: result.files,
          nodes: result.graph.nodes.length,
          edges: result.graph.edges.length,
          parsedFiles: result.parsedFiles,
          cachedFiles: result.cachedFiles,
          durationMs: result.durationMs,
          ...(result.skippedLarge > 0 ? {skippedLarge: result.skippedLarge} : {}),
          ...(result.capped ? {capped: true, note: `Capped at the file limit; the graph covers the first ${result.files} files.`} : {}),
          ...(result.walkCappedAt ? {capped: true, note: `The workspace walk stopped at ${result.walkCappedAt} entries; the graph is partial.`} : {}),
        };
      } catch (error) {
        return {ok: false, toolName: 'graphRebuild', error: error instanceof Error ? error.message : String(error), recoverable: true, suggestedNextStep: 'Retry, or report the error if it persists; graph unavailability never blocks other tools.'};
      }
    },
  }),
};
