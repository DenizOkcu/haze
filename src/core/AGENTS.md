# src/core/AGENTS.md

Core agent behavior, output reduction, safety classification, sessions, validation parsing, tasks, and subagents.

## Boundaries

- Core modules should be UI-agnostic and mostly provider-agnostic.
- Avoid importing React/Ink, CLI mode state, or settings UI code here.
- Prefer pure functions with small typed inputs/outputs. Side-effecting modules (`session`, `tasks`, logs, subagent execution) should keep filesystem/model interactions explicit.

## Important subtrees

- `agent/` — context accounting, model-message compaction, request assembly, tool-result helpers, turn budgets, events, work state, and goal policy (intent classification, session-goal state, completion prompts).
- `shellOutput/` — command-aware reduction of shell stdout/stderr, with validation/git/search/diff/json/log reducers and line filters.
- `attachments/` — user-typed image attachment resolution, pasted-image placeholder recognition (`[Image #N]` via `imagePaste.ts`), and turn-scoped read blessings for explicit paths.
- `safety/` — shell command trait/risk classification and fail-closed URL SSRF guard, including malformed IP-shaped literals.
- `session/` — lazy durable JSONL session storage, resumable-session summaries/restore helpers, bounded lossless conversation snapshots, and slimming for separate streaming/tool events.
- `subagent/` — independent tool-loop runner, execution profiles, coordination, and mutation policy used by the `subagent` tool and `/fleet`.
- `tasks/` — workspace-local `.haze/tasks.json` storage.
- `validation/` — parser for test/typecheck/lint/build output summaries.
- `toolOutput/` — shared token/char reduction metrics.
- `process/` — bounded subprocess primitive and shared process-tree signaling (byte-bounded stdout/stderr, timeout, abort, escalation, retained-pipe fallback) used by `shell`, `grep`, and LSP teardown.
- `io/` — bounded UTF-8 stream readers (line iteration, sparse-indexed exact page reads, byte-prefix reads) that cap memory and returned text.
- `paths.ts` — haze's user-data roots (`HAZE_DIR`, `GLOBAL_SKILLS_DIR`, `GLOBAL_PLUGINS_DIR`), consumed by config, skills, sessions and logs. It depends only on Node, so it sits at the bottom of the layer order and lets `core` stay free of `config` imports (ARCH-02).
- `ignore/` — the in-process `.gitignore`/`.git/info/exclude` classifier (`createIgnoreClassifier`, `resolveGitDirs`, fail-open reads / fail-closed mutation guards) shared by the file tools, LSP pool, `@path` completion and the code-graph builder. It depends only on Node, the `ignore` package and `utils/`; keep it free of `llm`/`cli` imports (ARCH-01).
- `limits.ts` — centralized byte/text budgets referenced by every collector/reader/storage module.
- `persistence/` — ordered, flushable append writers backing sessions and debug logs, plus `privateStorage.ts`, the single private-permission (`0700`/`0600`) write helper for `~/.haze` state. It lives in `core/` so sessions and logs never import `config` (ARCH-02).
- `toolResultTypes.ts` — structured tool-result types and guards (`ToolFailureReasonCode`, `ValidationKind`, `ValidationSummary`, `ToolDiffLine`) shared by tools, formatters, the completion policy and the session store. Keep it free of `llm`/`cli` imports: it is what lets `core` consume tool-result contracts without depending on the tool layer (ARCH-01).
- `contextFileTypes.ts` — the `ContextFile` contract (path, content, optional `signature`) of one loaded `CLAUDE.md`/`AGENTS.md`. `config/contextFiles.ts` loads the files and re-exports the type; it lives here so `core/agent/contextBudget.ts` can account for context files without importing `config` (ARCH-02). Keep `core` free of `config` imports: anything it needs from there moves down into `core`.

## Contracts

Maintainability focus:

- Keep loop and safety policy in shared core helpers when both main-agent and subagent flows need it.
- Prefer metadata/reporting for safety classifiers unless a caller explicitly documents enforcement.

- Core should not require configured provider settings except where explicitly passed in.
- Keep serialized shapes backward-tolerant: sessions and tasks may be read after upgrades. Session creation is deferred until resumable content exists, and old zero-message files remain readable but must be omitted from resume/latest listings.
- Tool/result summaries must remain protocol-safe AI SDK `ModelMessage` values.
- Safety classifiers provide metadata and blocking helpers where documented; shell classification is not a confirmation gate.
- Output reduction should reduce context size without hiding actionable failures.

## Tests

Core behavior is heavily tested under `tests/core/**`. If a core type or result shape changes, update both direct core tests and any CLI/LLM tests that consume that shape.
