/**
 * Graph build orchestration: walk the workspace, extract (cache-first), and
 * resolve cross-file relationships into the final edge set.
 *
 * Safety: the walk reuses the file tools' own confinement — in-process
 * gitignore evaluation, `.git`/`node_modules` skipping (walkDir), cwd
 * confinement, and the shared secret-path refusals — so the graph never reads
 * a file the file tools would refuse. Parsing is deterministic tree-sitter
 * only: no LLM, no network, no shell.
 *
 * Incremental behavior: extraction results are content-hash cached, so a
 * rebuild only re-parses new/changed files; removed files drop out naturally.
 * Cross-file resolution always re-runs — it is cheap and corpus-wide.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {walkDir} from '../../utils/fs.js';
import {workspaceRoot} from '../../utils/path.js';
import {createIgnoreClassifier} from '../ignore/gitIgnore.js';
import {isProtectedSecretPath} from '../safety/secretPaths.js';
import {contentHash, extractFile, isGraphSupportedExtension, resolveImportSpecifier, EXTRACTOR_VERSION, type FileExtraction} from './extract.js';
import {detectCommunities} from './analyze.js';
import {GRAPH_SCHEMA_VERSION, symbolNodeId, type CodeGraph, type GraphEdge, type GraphNode, type GraphNodeKind} from './model.js';
import {graphStoreFor, pruneExtractionCache, readCachedExtraction, readGraph, readManifest, writeCachedExtraction, writeGraph, type GraphManifest, type GraphStore} from './store.js';

/** Upper bound on files considered per build; larger workspaces get a visible partial notice, not a silent hang. */
const GRAPH_MAX_FILES = 20_000;
/** Walk entry budget; reaching it means the walk stopped early and the graph is partial. */
const GRAPH_WALK_MAX_ENTRIES = 60_000;
const EXTRACTION_CACHE_MAX_ENTRIES = 40_000;
/**
 * Files above this size are bundles or generated code (vendored runtimes,
 * minified output, parser tables). Indexing them adds thousands of nodes no
 * one navigates to, and they drowned graph answers, so they are skipped.
 */
const BUNDLED_SOURCE_BYTES = 150_000;

/**
 * Vendored third-party code is not part of the workspace's own structure and
 * is left out of the graph: `vendor`/`vendored`/`third_party`-style directories
 * and minified `*.min.*` bundles.
 */
function isVendoredPath(file: string): boolean {
  const segments = file.split('/');
  return segments.slice(0, -1).some(segment => /^(?:vendor|vendors|vendored|third[-_]party|external|extern)$/i.test(segment))
    || /\.min\.[a-z]+$/.test(segments.at(-1) ?? '');
}

export interface GraphBuildOptions {
  /** Permit intentional shrink (mass deletion); otherwise a near-empty rebuild of a healthy graph is refused. */
  force?: boolean;
  /** Progress callback per processed file (used by /graph for user feedback). */
  onProgress?: (processed: number, total: number) => void;
  /** Storage override (tests build a temp workspace without touching `~/.haze`). */
  store?: GraphStore;
  /** Walk entry budget override (tests use a small value to exercise the cap). */
  maxWalkEntries?: number;
}

export interface GraphBuildResult {
  ok: boolean;
  store: GraphStore;
  graph: CodeGraph;
  files: number;
  skippedLarge: number;
  parsedFiles: number;
  cachedFiles: number;
  durationMs: number;
  incremental: boolean;
  capped: boolean;
  /** True when the resolved graph was identical to the stored one: nothing was rewritten. */
  unchanged?: boolean;
  /** Number of entries the workspace walk stopped at, when it hit its budget (the graph is then partial). */
  walkCappedAt?: number;
}

/** A successful build keeps the graph "fresh" for this long; a noted mutation clears it at once. */
const GRAPH_FRESHNESS_MS = 10_000;

let backgroundBuildInFlight: Promise<GraphBuildResult | undefined> | undefined;
/** The one shared build: every entry point (startup, tools, /graph, /init) joins it. */
let inFlight: Promise<GraphBuildResult> | undefined;
let fresh: {root: string; result: GraphBuildResult; until: number} | undefined;
let mutationTick = 0;
let lastBuild: GraphBuildState | undefined;

export interface GraphBuildState {
  ok: boolean;
  finishedAt: number;
  error?: string;
}

/** A workspace file mutation happened: the next graph call must refresh, not trust the freshness window. */
export function noteGraphMutation(): void {
  mutationTick += 1;
  fresh = undefined;
}

/** Outcome of the most recent build attempt in this process; undefined before the first one. */
export function graphBuildStatus(): GraphBuildState | undefined {
  return lastBuild;
}

/** Resolves when no build is running (for callers that must not race one, e.g. `/graph delete`). */
export async function awaitGraphBuildIdle(): Promise<void> {
  await inFlight?.catch(() => undefined);
}

/**
 * Build (or refresh) the workspace graph. Single-flight: while one build
 * runs, every caller shares it — except a `force` request, which waits for
 * the running build and then runs its own so it is never superseded.
 */
export function buildWorkspaceGraph(options: GraphBuildOptions = {}): Promise<GraphBuildResult> {
  if (inFlight) {
    if (!options.force) return inFlight;
    return inFlight.catch(() => undefined).then(() => buildWorkspaceGraph(options));
  }
  const promise = performBuild(options)
    .then(
      (result: GraphBuildResult) => {
        lastBuild = {ok: true, finishedAt: Date.now()};
        return result;
      },
      (error: unknown) => {
        lastBuild = {ok: false, finishedAt: Date.now(), error: error instanceof Error ? error.message : String(error)};
        throw error;
      },
    )
    .finally(() => {
      if (inFlight === promise) inFlight = undefined;
    });
  inFlight = promise;
  return promise;
}

/**
 * One-shot, non-blocking graph ensure for startup and for every graph tool
 * call: kick off (or join) the shared incremental build and return its
 * promise. Within {@link GRAPH_FRESHNESS_MS} of the last successful build of
 * this workspace — and with no noted mutation since — the previous result is
 * returned without touching the filesystem. Never rejects: on failure the
 * error is kept in {@link graphBuildStatus} and the graph tools report it.
 * Not a daemon: no watching.
 */
export function ensureGraphInBackground(deps: {build?: () => Promise<GraphBuildResult>; onActivity?: (building: boolean) => void} = {}): Promise<GraphBuildResult | undefined> {
  if (!deps.build && fresh && fresh.root === workspaceRoot() && Date.now() < fresh.until) return Promise.resolve(fresh.result);
  if (backgroundBuildInFlight) return backgroundBuildInFlight;
  const tick = mutationTick;
  const build = deps.build ?? (async () => {
    const result = await buildWorkspaceGraph();
    // A mutation noted while this build ran must win over the new window.
    if (tick === mutationTick) fresh = {root: workspaceRoot(), result, until: Date.now() + GRAPH_FRESHNESS_MS};
    return result;
  });
  backgroundBuildInFlight = (async () => {
    deps.onActivity?.(true);
    try {
      return await build();
    } finally {
      deps.onActivity?.(false);
    }
  })().catch(() => undefined).finally(() => {
    backgroundBuildInFlight = undefined;
  });
  return backgroundBuildInFlight;
}

const CALLABLE_KINDS: ReadonlySet<GraphNodeKind> = new Set(['function', 'method', 'class']);

/** True when `outer`'s extent spans all of `inner`. */
function encloses(outer: FileExtraction['symbols'][number], inner: FileExtraction['symbols'][number]): boolean {
  return outer.line <= inner.line && (outer.endLine ?? Infinity) >= inner.endLine;
}

/**
 * The symbol whose extent contains a source line — the caller for a call
 * site. Callable owners (function/method/class) win over fields and types:
 * an arrow function assigned to a field is still that field's value, but
 * naming the field as the caller produced lines like "calls budgeted (field
 * …)" that did not identify any real function. The innermost containing
 * symbol wins; a line outside every callable has no symbol caller (the file
 * is the caller). A symbol without `endLine` (graphs written before schema 2)
 * is treated as open-ended, which is the old nearest-preceding-line rule.
 */
function enclosingSymbolId(extraction: FileExtraction, line: number): string | undefined {
  let best: {id: string; line: number} | undefined;
  for (const symbol of extraction.symbols) {
    if (!CALLABLE_KINDS.has(symbol.kind)) continue;
    if (symbol.line > line || (symbol.endLine ?? Infinity) < line) continue;
    if (!best || symbol.line > best.line) best = {id: symbol.id, line: symbol.line};
  }
  return best?.id;
}

/** Nearest class whose definition precedes the line — best-effort owner for `this.method()` calls. */
function enclosingClassName(extraction: FileExtraction, line: number): string | undefined {
  let best: {name: string; line: number} | undefined;
  for (const symbol of extraction.symbols) {
    if (symbol.kind !== 'class' || symbol.line > line) continue;
    if (!best || symbol.line > best.line) best = symbol;
  }
  return best?.name;
}

async function performBuild(options: GraphBuildOptions): Promise<GraphBuildResult> {
  const started = Date.now();
  const root = workspaceRoot();
  const store = options.store ?? graphStoreFor(root);
  const previousManifest = await readManifest(store).catch(() => undefined);

  // --- Walk -----------------------------------------------------------------
  const ignoreClassifier = createIgnoreClassifier(root);
  const ignoreBatch = (entries: Parameters<typeof ignoreClassifier.classify>[0]) => ignoreClassifier.classify(entries);
  const maxWalkEntries = options.maxWalkEntries ?? GRAPH_WALK_MAX_ENTRIES;
  const walked = await walkDir(root, {recursive: true, maxEntries: maxWalkEntries, ignoreBatch});
  const walkCappedAt = walked.length >= maxWalkEntries ? maxWalkEntries : undefined;
  const homeDir = os.homedir();
  const sourceFiles = walked
    .filter(entry => entry.isFile && isGraphSupportedExtension(path.extname(entry.name).toLowerCase()))
    .filter(entry => !isProtectedSecretPath(entry.absolutePath, homeDir))
    .map(entry => entry.path.replace(/\\/g, '/'))
    .filter(file => !isVendoredPath(file))
    .sort();
  const capped = sourceFiles.length > GRAPH_MAX_FILES;
  const files = capped ? sourceFiles.slice(0, GRAPH_MAX_FILES) : sourceFiles;

  // --- Extract (cache-first) -------------------------------------------------
  const extractions = new Map<string, FileExtraction>();
  const signatures: GraphManifest['files'] = {};
  let parsedFiles = 0;
  let cachedFiles = 0;
  let skippedLarge = 0;

  for (const [index, file] of files.entries()) {
    options.onProgress?.(index + 1, files.length);
    const stat = await fs.stat(path.join(root, file)).catch(() => undefined);
    // Unreadable file: skip honestly; staleness reports it, builds never fail on one file.
    if (!stat) continue;
    if (stat.size > BUNDLED_SOURCE_BYTES) {
      skippedLarge += 1;
      continue;
    }
    const known = previousManifest?.files[file];
    const signature = {size: stat.size, mtimeMs: stat.mtimeMs};
    // Manifest-first: an unchanged size+mtime with a stored hash needs no source read.
    const unchanged = known?.hash != null && known.size === stat.size && known.mtimeMs === stat.mtimeMs ? known.hash : undefined;
    const hit = unchanged ? await readCachedExtraction(store, unchanged) : undefined;
    if (hit && hit.file === file && unchanged) {
      extractions.set(file, hit);
      signatures[file] = {...signature, hash: unchanged};
      cachedFiles += 1;
      continue;
    }
    const content = await fs.readFile(path.join(root, file), 'utf8').catch(() => undefined);
    if (content === undefined) continue;
    const hash = contentHash(content);
    let extraction = await readCachedExtraction(store, hash);
    if (!extraction || extraction.file !== file) {
      try {
        extraction = await extractFile(file, content);
      } catch {
        continue; // e.g. grammar unavailable; keep building the rest.
      }
      parsedFiles += 1;
      await writeCachedExtraction(store, hash, extraction);
    } else {
      cachedFiles += 1;
    }
    extractions.set(file, extraction);
    signatures[file] = {...signature, hash};
  }

  // --- Resolve + persist --------------------------------------------------------
  const {nodes, edges} = resolveGraph(extractions);
  const fingerprint = contentHash(`${JSON.stringify(nodes)}\n${JSON.stringify(edges)}`);
  // Same resolved graph as the stored one: keep the stored document (and its
  // mtime, which cheaper readers cache on) and skip communities and writes.
  if (!options.force && previousManifest?.fingerprint === fingerprint && previousManifest.extractorVersion === EXTRACTOR_VERSION) {
    const previous = await readGraph(store).catch(() => undefined);
    if (previous) {
      return {ok: true, store, graph: previous, files: files.length, skippedLarge, parsedFiles, cachedFiles, durationMs: Date.now() - started, incremental: cachedFiles > 0, capped, unchanged: true, ...(walkCappedAt ? {walkCappedAt} : {})};
    }
  }
  const graph: CodeGraph = {
    schemaVersion: GRAPH_SCHEMA_VERSION,
    extractorVersion: EXTRACTOR_VERSION,
    builtAt: new Date().toISOString(),
    // Indexed files, not walked ones: skipped (too large, unreadable) files are not in the graph.
    fileCount: extractions.size,
    nodes,
    edges,
  };
  detectCommunities(graph);

  await writeGraph(store, graph, {extractorVersion: EXTRACTOR_VERSION, workspaceRoot: root, files: signatures, fingerprint}, {force: options.force});
  await pruneExtractionCache(store, EXTRACTION_CACHE_MAX_ENTRIES);

  return {ok: true, store, graph, files: files.length, skippedLarge, parsedFiles, cachedFiles, durationMs: Date.now() - started, incremental: cachedFiles > 0, capped, ...(walkCappedAt ? {walkCappedAt} : {})};
}

/**
 * Pure corpus resolution: per-file extractions → graph nodes and edges with
 * cross-file bindings resolved (imports rewritten through NodeNext `.js`
 * specifiers, calls/heritage bound to imported symbols as INFERRED edges).
 */
export function resolveGraph(extractions: Map<string, FileExtraction>): {nodes: GraphNode[]; edges: GraphEdge[]} {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const fileSet = new Set(extractions.keys());

  for (const [file, extraction] of extractions) {
    nodes.push({id: file, label: path.posix.basename(file), kind: 'file', file, line: 1});
    const taken = new Set<string>([file]);
    for (const symbol of extraction.symbols) {
      nodes.push({id: symbolNodeId(file, symbol.name, symbol.line, taken), label: symbol.name, kind: symbol.kind, file, line: symbol.line, endLine: symbol.endLine});
    }
  }

  /** Resolve an exported name in a file to its symbol id (one re-export hop). */
  const resolveExportedSymbol = (targetFile: string, exportedName: string, depth = 0): string | undefined => {
    const target = extractions.get(targetFile);
    if (!target || depth > 1) return undefined;
    const sameName = target.symbols.filter(symbol => symbol.name === exportedName);
    // Prefer the exported, top-level symbol over a same-named method or
    // local; fall back to the first match only when the name is unique.
    const direct = sameName.find(symbol => target.exports.includes(symbol.name) && symbol.owner == null)
      ?? (sameName.length === 1 ? sameName[0] : undefined);
    if (direct) return direct.id;
    for (const reExport of target.imports) {
      if (reExport.kind !== 'export-from') continue;
      const resolved = resolveImportSpecifier(targetFile, reExport.specifier, fileSet);
      if (!resolved) continue;
      const binding = reExport.bindings.find(candidate => candidate.importedName === exportedName);
      if (binding) return resolveExportedSymbol(resolved, binding.importedName, depth + 1);
    }
    return undefined;
  };

  for (const [file, extraction] of extractions) {
    // callable symbols by name: a call binds only when one candidate is unambiguous
    const callablesByName = new Map<string, FileExtraction['symbols']>();
    for (const symbol of extraction.symbols) {
      if (!CALLABLE_KINDS.has(symbol.kind)) continue;
      const bucket = callablesByName.get(symbol.name);
      if (bucket) bucket.push(symbol);
      else callablesByName.set(symbol.name, [symbol]);
    }
    /** Callables that enclose `symbol` (its lexical ancestors); nesting is strict, so extents suffice. */
    const ancestorsOf = (symbol: FileExtraction['symbols'][number]): FileExtraction['symbols'] =>
      extraction.symbols.filter(other => other !== symbol && encloses(other, symbol) && CALLABLE_KINDS.has(other.kind));
    /**
     * The one callable with this name, or the one that is in scope at the line:
     * the call sits inside it (recursion), or the call's enclosing callable is
     * one of its ancestors. Undefined when ambiguous — never guess a target.
     */
    const localCallable = (name: string, line: number): string | undefined => {
      const candidates = callablesByName.get(name) ?? [];
      if (candidates.length === 1) return candidates[0]!.id;
      const inside = candidates.filter(symbol => symbol.line <= line && symbol.endLine >= line);
      if (inside.length === 1) return inside[0]!.id;
      const caller = enclosingSymbolId(extraction, line);
      const inScope = caller ? candidates.filter(symbol => ancestorsOf(symbol).some(ancestor => ancestor.id === caller)) : [];
      return inScope.length === 1 ? inScope[0]!.id : undefined;
    };
    // local binding name (imports included) -> symbol id in another file
    const importedBindingToSymbol = new Map<string, string>();
    // namespace alias -> the file it imports
    const namespaceImportToSymbol = new Map<string, string>();

    for (const entry of extraction.imports) {
      // Per-language resolution: package/namespace/system specifiers return undefined.
      const targetFile = resolveImportSpecifier(file, entry.specifier, fileSet);
      if (!targetFile) continue;
      edges.push({source: file, target: targetFile, relation: 'imports', confidence: 'EXTRACTED', file, line: entry.line});
      for (const binding of entry.bindings) {
        const targetId = resolveExportedSymbol(targetFile, binding.importedName);
        if (targetId) importedBindingToSymbol.set(binding.localName, targetId);
      }
      // `ns.fn()` binds only through a real namespace import of `ns`.
      if (entry.namespaceImport) namespaceImportToSymbol.set(entry.namespaceImport, targetFile);
      if (entry.defaultImport) {
        // Default imports bind to the target's single callable export when
        // unambiguous; several candidates stay unresolved rather than guessed.
        const target = extractions.get(targetFile)!;
        const callables = target.symbols.filter(symbol => target.exports.includes(symbol.name) && (symbol.kind === 'function' || symbol.kind === 'class'));
        const unique = callables.length === 1 ? callables[0] : undefined;
        if (unique) importedBindingToSymbol.set(entry.defaultImport, unique.id);
      }
    }

    for (const call of extraction.calls) {
      const sourceId = enclosingSymbolId(extraction, call.line);
      if (call.thisCall) {
        const className = enclosingClassName(extraction, call.line);
        const targetId = className
          ? extraction.symbols.find(symbol => symbol.name === call.name && symbol.owner === className)?.id
          : undefined;
        if (targetId) edges.push({source: sourceId ?? file, target: targetId, relation: 'calls', confidence: 'EXTRACTED', file, line: call.line});
        continue;
      }
      if (call.namespace) {
        const namespaceFile = namespaceImportToSymbol.get(call.namespace);
        const targetId = namespaceFile ? resolveExportedSymbol(namespaceFile, call.name) : undefined;
        if (targetId) edges.push({source: sourceId ?? file, target: targetId, relation: 'references', confidence: 'INFERRED', file, line: call.line});
        continue;
      }
      const importedId = importedBindingToSymbol.get(call.name);
      if (importedId) {
        edges.push({source: sourceId ?? file, target: importedId, relation: 'calls', confidence: 'INFERRED', file, line: call.line});
        continue;
      }
      const localId = localCallable(call.name, call.line);
      if (localId) {
        edges.push({source: sourceId ?? file, target: localId, relation: 'calls', confidence: 'EXTRACTED', file, line: call.line});
      }
    }

    for (const reference of extraction.references ?? []) {
      const targetId = importedBindingToSymbol.get(reference.name);
      if (targetId) {
        edges.push({source: enclosingSymbolId(extraction, reference.line) ?? file, target: targetId, relation: 'references', confidence: 'INFERRED', file, line: reference.line});
      }
    }

    for (const heritage of extraction.heritage) {
      const sourceId = enclosingSymbolId(extraction, heritage.line);
      const importedId = importedBindingToSymbol.get(heritage.name);
      const localClass = callablesByName.get(heritage.name)?.filter(symbol => symbol.kind === 'class') ?? [];
      const localId = localClass.length === 1 ? localClass[0]!.id : undefined;
      const target = importedId ?? localId;
      if (target) {
        edges.push({source: sourceId ?? file, target, relation: 'inherits', confidence: importedId ? 'INFERRED' : 'EXTRACTED', file, line: heritage.line});
      }
    }

    for (const symbol of extraction.symbols) {
      edges.push({source: file, target: symbol.id, relation: 'defines', confidence: 'EXTRACTED', file, line: symbol.line});
    }
  }

  return {nodes, edges};
}
