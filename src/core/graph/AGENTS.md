# AGENTS.md — src/core/graph

Native code-graph intelligence: a persistent, deterministic symbol graph of the
workspace (files, symbols, calls, imports, inheritance) built with tree-sitter
WASM, queried by the `graph*` tools (`src/llm/tools/graphTools.ts`) and `/graph`.

The graph is **language-agnostic**: extraction dispatches through per-language
profiles, so any language with a vendored grammar works end-to-end.

## Layout

- `model.ts` — graph document + in-memory index; `GRAPH_SCHEMA_VERSION` gates
  persisted-graph compatibility, `EXTRACTOR_VERSION` (in `extract.ts`) gates
  cache compatibility.
- `profile.ts` — the shared extraction contract: `FileExtraction` shape,
  `LanguageProfile` interface, and tree-walk helpers.
- `languages/` — one profile per language family plus `index.ts`, the single
  registry mapping file extensions → vendored grammar WASM + profile.
  Currently: ECMAScript (js/ts/tsx/jsx/mjs/cjs/mts/cts), Python, Go, Rust,
  Java, C, C++, C#, Ruby, PHP, Kotlin, Lua, Bash. Grammars are vendored in
  `assets/graph-grammars/` (shipped via package `files`; sources and refresh
  steps in `assets/graph-grammars/NOTICE.md`).
- `extract.ts` — parser management (web-tree-sitter 0.27.x, grammar WASM cache)
  and `extractFile()` dispatch; also `resolveImportSpecifier()`, which delegates
  to the source file's profile.
- `buildGraph.ts` — workspace walk (in-process gitignore via `core/ignore/gitIgnore.ts` and secret-path confinement via `core/safety/secretPaths.ts`) and `resolveGraph()` cross-file resolution.
- `store.ts` — persistence under `~/.haze/graphs/<project path>/` (graph.json,
  manifest signatures, content-hash extraction cache), shrink guard.
- `lookup.ts` — exact lookups over the index: `searchSymbols` (name →
  definition sites), `definitionSites`, `buildOutline` (directory → files →
  symbols) and `definitionNameFromPattern` (the symbol a grep pattern names).
  Pure; backs `graphSearch`, `graphOutline` and the grep/listFiles augmentation.
- `query.ts` — IDF scoring, seed selection, hub-damped traversal,
  token-budgeted rendering, shortest path.
- `analyze.ts` — communities (label propagation), god nodes, import cycles
  (Tarjan SCC), blast radius, `/graph` report.
- `digest.ts` — bounded structure digest for LLM compaction prompts.

## Contracts

- Determinism first: no LLM, no network, no shell in the build path. Same tree,
  same graph.
- Bump `EXTRACTOR_VERSION` on **every** change to extraction/derivation logic —
  content-hash caches otherwise replay stale shapes (this bit us once already).
  Bump `GRAPH_SCHEMA_VERSION` when the persisted shape changes.
- Adding a language: vendor its ABI 14/15 grammar WASM into
  `assets/graph-grammars/` (see NOTICE.md — `tree-sitter-wasms@0.1.13` builds
  do NOT load on the 0.27.x runtime), add a `LanguageProfile` in `languages/`,
  register it in `languages/index.ts`, bump `EXTRACTOR_VERSION`, add tests in
  `tests/core/graph/languages.test.ts`.
- Extraction reads workspace files only through the shared safety layers:
  in-process gitignore, `.git`/`node_modules` skips, `secretPaths.ts` refusals.
  The graph must never read a file the file tools would refuse.
- Graph output is orientation and retrieval — never validation evidence, and
  never a substitute for a real check in the completion gate.
- Edge confidence is honest: `EXTRACTED` (explicit in source) vs `INFERRED`
  (resolved cross-file). Preserve the labels end-to-end into tool output.
- Unresolvable imports (package paths, namespaces, system includes) are recorded
  in the extraction but create no cross-file edge — never guess a target.
- Staleness must be visible: results annotate `graph.stale`, and the manifest
  signature check (`computeStaleness`) is the source of truth.
- Seed quality: only nodes matching a *specific* term seed a query (rare in the
  graph and rare relative to the question's rarest term); nodes matching common
  words alone and test files never seed when better matches exist. Traversal
  does not follow `defines` edges (containment turns every file into a hub);
  `graphExplain` omits them too.
- The graph is the primary navigation surface: the `graph` group is always
  exposed to the main agent (`requestContext.ts`), and `grep`/`listFiles` read
  the *stored* graph via `llm/tools/graphLookup.ts` (never triggering a build)
  to add definition sites and directory outlines.
- Vendored and bundled code stays out of the graph: `vendor`/`third_party`-style
  directories, `*.min.*` files, and files above 150 KB.
- No daemons: builds are explicit (`graphRebuild`, `/graph`) plus one non-blocking `ensureGraphInBackground()` at chat startup that creates or incrementally refreshes the graph on every start. Every `graph*` query call refreshes first through the same shared in-flight build, so the model never reads a graph older than the working tree.
- web-tree-sitter runs on the 0.27.x line; the vendored grammars are prebuilt
  ABI 14/15 builds from `@vscode/tree-sitter-wasm` (JS/TS/TSX) and
  `tree-sitter-wasm` (every other language). Do not vendor from
  `tree-sitter-wasms@0.1.13`: those emscripten side-modules do not load on the
  0.27.x runtime, and the 0.23.x runtime ABI is equally incompatible with the
  current builds. See `assets/graph-grammars/NOTICE.md` for refresh steps.
- Tests live in `tests/core/graph/` (pure units + temp-dir store tests); the
  store is injectable via its `GraphStore` paths, so tests never touch
  `~/.haze`.
