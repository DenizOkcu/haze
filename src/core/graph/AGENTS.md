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
- ECMAScript symbols: declarators with object/array/`new`/call values become
  `field` symbols only at module top level; inside a function body they are
  locals and stay out. Arrow/function-valued declarators are `function`
  symbols at every depth. Depth is the signal — no name deny-list.
- Symbols are extents: every profile sets `endLine` (inclusive) next to `line`. A call
  or heritage site is attributed to the innermost function/method/class whose
  extent contains it; a site outside every callable has the file as caller.
  `this.method()` keeps the nearest-preceding-class rule.
- Same-name locals bind only when unambiguous: one callable with the name, the
  one whose extent contains the site, or the one whose ancestor is the site's
  enclosing callable. Otherwise no edge — never guess. Exported names resolve
  to the exported top-level symbol before a same-named method.
- `references` is a real relation, emitted only by the ECMAScript profile and
  always `INFERRED`: `ns.fn()` binds when `ns` is a namespace import whose
  file exports `fn`; `<Foo />` in TSX binds when `Foo` is an imported binding.
  Profiles may implement the optional `references(root)` method for non-call
  uses. A plain `obj.method()` still creates no edge.
- The workspace walk stops at a 60,000-entry budget (`maxWalkEntries` override
  for tests); hitting it is reported (`walkCappedAt`, a partial-graph note in
  `graphRebuild` and `/graph`), never silent. `graph.fileCount` is the number
  of indexed files, not walked ones.
- Failed grammar loads are not cached: a rejected parser or language promise is
  dropped so the next call retries.
- Staleness must be visible: results annotate `graph.stale`, and the manifest
  signature check (`computeStaleness`) is the source of truth.
- Seed quality: only nodes matching a *specific* term seed a query (rare in the
  graph and rare relative to the question's rarest term); nodes matching common
  words alone and test files never seed when better matches exist, and `field`
  nodes never seed when a function/method/class/type match exists. Traversal
  does not follow `defines` edges (containment turns every file into a hub);
  `graphExplain` omits them too.
- `degree` counts relationships only: `defines` (containment) edges are excluded
  from `GraphIndex.degree`, so the hub threshold, god nodes, lookup ranking and
  `graphExplain.degree` (which matches the lists it shows) are not skewed by
  file size. Communities likewise propagate over relationships only; a file
  with no relationship edges keeps its own label.
- `graphQuery` tokenises pasted identifiers on camelCase/PascalCase/snake_case
  boundaries (keeping the whole identifier too), prefers label hits at a word
  boundary, demotes `field` nodes below function/class/method/type matches,
  and qualifies a label shared by several rendered nodes with its file's
  basename. Its result carries `seedCount` plus structured `seeds`
  (`label, kind, file, line`) and a hint when every seed is a field or lives
  in a test file. No stemming: `compacted` does not match `compaction`.
- Symbol lookup (`resolveNode` in `query.ts`, shared by `graphExplain`,
  `graphAffected`, `graphPath`): tiers are exact file → exact label → (for
  path-shaped queries) file paths → label substrings at word/camelCase
  boundaries → file paths; a lower tier is used only when every higher one
  is empty, path tiers never return a symbol, and source beats tests before
  degree. Same-tier rivals are returned as `alternatives` with an ambiguity
  note; an optional `file` input (path or basename) narrows the lookup.
- Result completeness is actionable: `graphOutline` exposes
  `maxFilesPerDirectory` and `maxSymbolsPerFile` so `truncated` has a remedy,
  and `graphAffected` states its floor caveat on every result.
- The graph is the primary navigation surface: the `graph` group is always
  exposed to the main agent (`requestContext.ts`), and `grep`/`listFiles` read
  the *stored* graph via `llm/tools/graphLookup.ts` (never triggering a build)
  to add definition sites and directory outlines.
- Vendored and bundled code stays out of the graph: `vendor`/`third_party`-style
  directories, `*.min.*` files, and files above 150 KB.
- No daemons: builds are explicit (`graphRebuild`, `/graph`) plus one non-blocking `ensureGraphInBackground()` at chat startup that creates or incrementally refreshes the graph on every start.
- One single-flight build: `buildWorkspaceGraph` is the only build and every entry
  point (startup, graph tools, `/graph`, `/init`) joins the in-flight one; a
  `force` request waits for it and then runs its own. `awaitGraphBuildIdle()`
  precedes `/graph delete`. Builds accept an injectable `store` for tests.
- Cheap refresh: the manifest is read first and an unchanged size+mtime with a
  stored `hash` is served from the extraction cache without reading the source.
  A fingerprint of the resolved nodes+edges is stored in the manifest; when it
  is unchanged and the extractor version matches, nothing is written
  (`unchanged: true`) — communities are not recomputed and `graph.json`'s mtime
  stays stable for the cheaper stored-graph readers.
- Freshness window: for `GRAPH_FRESHNESS_MS` (10 s) after a successful build of
  the same workspace, graph calls reuse that result without touching the
  filesystem. Every successful mutating tool call (and a failed network Git
  call) calls `noteGraphMutation()` in the tool wrapper, which ends the window
  at once; changes made outside the tools (e.g. `git checkout` via shell) are
  picked up within the window.
- Honest failures: a failed build never rejects the shared ensure, but its
  error is kept in `graphBuildStatus()` and every graph result then carries
  `refresh: {ok: false, error}` plus a note (naming `graphRebuild` with `force`
  for a shrink-guard refusal) instead of the "files changed" `staleNote`.
- web-tree-sitter runs on the 0.27.x line; the vendored grammars are prebuilt
  ABI 14/15 builds from `@vscode/tree-sitter-wasm` (JS/TS/TSX) and
  `tree-sitter-wasm` (every other language). Do not vendor from
  `tree-sitter-wasms@0.1.13`: those emscripten side-modules do not load on the
  0.27.x runtime, and the 0.23.x runtime ABI is equally incompatible with the
  current builds. See `assets/graph-grammars/NOTICE.md` for refresh steps.
- Tests live in `tests/core/graph/` (pure units + temp-dir store tests); the
  store is injectable via its `GraphStore` paths, so tests never touch
  `~/.haze`.
