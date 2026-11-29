# src/config/AGENTS.md

Runtime configuration, paths, context files, and provider/server settings.

## Responsibilities

- `core/paths.ts` defines haze's user-data roots such as `~/.haze` and global skills paths. It lives in `core/` (not here) so the session store, logs and graph store never import `config` (ARCH-02).
- `settings.ts` reads/writes `~/.haze/settings.json`, preserves legacy fields, and defines settings types. Optional tunables (`modelRetries`, `retryBaseDelayMs`, `streamIdleTimeoutMs` (idle-stall window; class-aware built-in default 5 min hosted / 30 min loopback-local), `contextWindowFallbackTokens`, `localContextWindowFallbackTokens`, `manualCompaction`, `theme`, `steeringProfile` (`standard` default or `compact`), `escalationModel` (a validated `provider:model` selector; whether it actually resolves is checked by the provider layer at switch time), …) are validated loudly at parse time and left unset on disk when defaulted; `theme` names are validated by `resolveTheme` at startup (the schema passes the string through).
- `providers.ts` normalizes configured providers, resolves active provider/model, handles `provider:model` selectors, and migrates legacy OpenRouter settings only when legacy data exists. `providerModelFacts.ts` holds the curated known-model metadata (context-window/max-output keyed by model-name pattern) slotted between per-model `modelLimits` and the user fallback; values are input-safe (the smaller window wins when variants differ) and local inference servers never consult it.
- `providerPresets.ts` contains UI presets and model IDs; `providerModelFacts.ts` is the source for endpoint/model limits and reasoning profiles. Live discovery and user settings take precedence; local presets never suggest models. `modelDiscovery.ts` performs bounded OpenAI-compatible `/models` discovery and local Ollama probing. Discovery validates credential transport before fetch and bounds responses.
- `contextFiles.ts` loads global and workspace `CLAUDE.md`/`AGENTS.md`, including lazy scoped nested files, display signatures, and read notifications for turn-time refresh. The `ContextFile` interface itself lives in `core/contextFileTypes.ts` and is re-exported here (so `core` never imports `config`, ARCH-02).
- `lspSettings.ts`, `mcpSettings.ts`, and `skillSettings.ts` mirror settings-file management for optional integrations. Skill overrides are keyed by name plus scope (`global` or `project`); an omitted scope is legacy-compatible and means `global`.
- `inputHistory.ts` persists prompt history.
- `updateCheck.ts` checks npm/latest version; keep it non-fatal.
- `core/persistence/privateStorage.ts` is the single helper for `~/.haze` home-state writes: `0700` dirs, `0600` atomic/append files, and opportunistic tightening of pre-existing overly-broad modes. All settings/session/log/history/update state must go through it. It lives in `core/` (not here) so sessions and logs never import `config` (ARCH-02).
- `endpointSecurity.ts` validates provider/MCP endpoints: credentialed remote plaintext HTTP is rejected at configuration and runtime; loopback HTTP (`localhost`, `*.localhost`, `127/8`, `::1`) remains supported.

## Provider/model contract

- There is no default provider or model. `activeProvider(settings)` requires an explicit saved provider, and `activeModel(settings)` requires an explicit saved provider/model pair that still resolves.
- Do not introduce user-facing environment variables for provider/model config.
- Provider key order is saved provider key, then legacy OpenRouter `apiKey`, then local-provider placeholder behavior where the client layer expects it.
- Custom/local OpenAI-compatible providers may intentionally use placeholder keys.
- Model selectors use `provider:model` in haze settings/UI, not slash-separated provider IDs.
- Providers carry an optional `capabilities` object. `images` is an explicit, informational declaration only: attached images are always sent and an incapable model surfaces its own provider error; `providerImageCapable(provider)` just reports the flag for the `(images)` label in `/settings` and the `/provider` toggle (F03). `reasoningEffort` explicitly enables or disables sending effort; unknown endpoints omit effort unless configured. `reasoningLevels` and `modelReasoningLevels` declare supported portable levels, and `reasoningFormat` selects effort or a supported binary wire format. Omission leaves the server default in control. Unknown capability keys round-trip through settings and provider upserts.

## Context file contract

- Startup order: `~/.claude/CLAUDE.md`, `~/.haze/AGENTS.md`, then ancestor `CLAUDE.md`/`AGENTS.md` from filesystem root to cwd.
- Nested files below cwd are loaded lazily by `readScopedContextFilesForPath` when file tools operate in their subtree.
- Context files carry optional `signature` values (`size:mtimeMs`) so callers can skip unchanged scoped guidance and reread changed guidance.
- Each file is capped by `MAX_CONTEXT_FILE_CHARS` and diagnostics estimate tokens/hash duplicate content.
- Display paths should be stable and user-friendly (`~`, relative cwd paths) because they appear in UI and model context.

## Settings safety

Current settings behavior:

- Missing `settings.json` reads as `{}`; malformed JSON or invalid known-field shape should throw an actionable error with the settings path.
- Settings writes should validate the public shape, preserve unknown fields, use temp-file-plus-rename style writes, and create/tighten files to `0600` under `0700` dirs via `privateStorage.ts`.
- Skill settings remain override-only. Enabling removes the matching name/scope override; disabling one scope must not affect a same-named skill in the other scope.
- `subagents` settings are passthrough-validated; `updateSubagentSettings` must preserve unknown root, subagent, and per-profile fields. Profiles and worker models are explicit—never inferred or silently replaced.
- Credentialed endpoints (provider keys, MCP Authorization headers) must pass `assertCredentialedEndpointSecure` before persisting or sending; reject non-loopback `http:` with credentials.

- Settings may contain API keys. Never log full settings or print secret fields unless the user explicitly asks and understands the risk.
- Write JSON/YAML atomically enough for normal CLI use and preserve unrelated existing fields where possible.
- haze assumes a single writer for `settings.json`. Writes are read-modify-write with an atomic temp-file-plus-rename, so the file cannot corrupt, but two concurrent haze instances can lose each other's updates. This is an accepted limitation (CR-027); do not add file locking unless a real need appears.
- Keep tests isolated from the real home directory by using temp dirs/mocks.

## Tests

Update matching `tests/config/*.test.ts` for any behavior change. Provider resolution and context-file discovery have important edge-case tests; run them directly before full validation.

- `hazeBuild.ts` validates the authenticated native deployment descriptor for `haze.build` / `haze1.5-builder-flash` and the previous alias. Capacity is deployment-bound and refreshed, never guessed from the service alias. The native preset supplies its hosted endpoint and preserves explicit selection; its kind survives provider renames. Native modalities are text/tools only.
