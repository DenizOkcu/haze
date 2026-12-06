# haze

haze is an open-source coding agent for your terminal. It works with local models and hosted providers.

Run it in your project and ask it to fix a bug, add a feature, or explain the code. haze can read and edit files, run commands, and check the results. Connect Ollama, LM Studio, OpenRouter, OpenAI, or another OpenAI-compatible endpoint, then pick the model you want to use.

[Quickstart](https://haze.build/quickstart.html) · [Documentation](https://haze.build/) · [Commands](https://haze.build/commands.html) · [Changelog](https://github.com/DenizOkcu/haze/blob/main/CHANGELOG.md)

[![Known Vulnerabilities](https://snyk.io/test/github/DenizOkcu/haze/badge.svg)](https://snyk.io/test/github/DenizOkcu/haze)

## What haze does

haze manages context, retries, and continuation during longer tasks. For implementation work, it tracks validation results and can continue when tasks or checks are incomplete. You can follow its tool calls and edits in the terminal.

Sessions can be resumed later. For work you do often, save instructions as a Markdown skill. haze also supports MCP and LSP servers.

In one [Harbor differential benchmark](https://github.com/DenizOkcu/haze/blob/main/benchmarks/harbor/results/20260816-224944-glm53-differential.html), haze 1.0.0 and three other harnesses each passed all 17 verifier tests using the same task, model, and backend. The report includes the runs and measurements. It covers one task and isn't a general ranking.

> **Supervise haze as you would a shell session.** haze has no sandbox or command approval layer. Shell commands run with your user permissions and can reach outside the project. File tools are scoped to the workspace. See the [safety model](#safety-model) and [SECURITY.md](https://github.com/DenizOkcu/haze/blob/main/SECURITY.md).

## Getting started

haze requires Node.js 22.13 or newer and runs on macOS and Linux. Native Windows support is on the 1.x roadmap; the current toolchain assumes a POSIX shell.

Install haze:

```bash
npm install -g @denizokcu/haze
```

Open haze from your project:

```bash
$ haze
```

On first run, create or choose a provider, then choose your first model:

```txt
/provider
/model
```

To use a local model, start Ollama or LM Studio and load a model. Choose the matching preset in `/provider`, then discover or enter the model in `/model`. You do not need an API key for a local server. For a hosted model, choose a provider preset and follow the sign-in or API-key prompts. The [quickstart](https://haze.build/quickstart.html) has setup examples.

Then try a task in your project:

```txt
find a failing test, fix the cause, and run the relevant tests
```

Review the tool calls, changes, and test results as haze works. Results depend on the model, task, and available tools.

`/provider` sets up any OpenAI-compatible endpoint, such as OpenRouter, OpenAI, LM Studio, Ollama, or a proxy. haze asks for a provider name, base URL, optional API key, and model names. The **OpenAI API Key** preset uses platform API billing. The **OpenAI Subscription** preset instead opens a ChatGPT browser login and uses the Codex Responses endpoint; no pasted session token is required. Its sign-in callback listens on a fixed localhost port (1455) required by the registered client, so a lingering process holding that port blocks sign-in until it exits; retry after freeing the port.

Cloud presets include a small set of current models; account discovery can expose more. The Ollama, LM Studio, llama.cpp, MLX Server, and vLLM presets do not suggest model names: use the models discovered from your own server, or enter them manually. Custom providers remain available. Preset changes do not modify previously saved providers or their models.

The **Mistral Vibe Subscription** preset opens Mistral's browser sign-in and stores the issued API key in Haze's private settings. It uses the regular Mistral API with Vibe's model alias; available models, quota, and any pay-as-you-go charges depend on the selected Mistral account and plan. Existing direct Mistral providers can use **sign in with Mistral Vibe** from their `/provider` actions to replace their key.

`/model` selects the model haze should use. The picker also offers `add models`, which fetches a provider's model list from its OpenAI-compatible `/models` endpoint so you can pick instead of typing; if the endpoint is unavailable you can still type model names. You can also set one directly:

```txt
/model anthropic/claude-sonnet-4.6
/model local:llama3.1
```

Sessions remember their provider and model across resume, continue, and fork, even if the global default changes. `/model` explicitly changes the current session's selection and the default for new sessions. Headless resume uses the saved selection unless `--model` overrides it for that run. If the saved model is no longer configured, choose or re-add it rather than silently switching models. Older sessions without model metadata adopt the current default when resumed.

### MCP servers

Use `/mcp` to connect [Model Context Protocol](https://modelcontextprotocol.io) servers and give the agent more tools. The interactive picker works like `/provider`: enable, disable, or remove a server; set its API key; or add one from a preset or custom configuration. The built-in Context7 preset provides current library documentation.

```txt
/mcp            # opens the server picker
# add server -> context7                       (preset)
# add server -> custom -> name -> http -> url  (custom remote)
# add server -> custom -> name -> stdio -> cmd (custom local)
```

API keys for HTTP/SSE servers are entered in a masked prompt and sent as `Authorization: Bearer <value>`. Stdio authentication belongs in the command or wrapper; haze does not attach HTTP headers to stdio. Servers persist in `~/.haze/settings.json` under `mcpServers`. Discovery and cleanup have bounded deadlines, failures are isolated, and MCP tools never shadow built-ins.

Saved settings live in `~/.haze/settings.json`. ChatGPT OAuth credentials live separately in `~/.haze/auth.json`; both files use private permissions. Provider keys and MCP headers require HTTPS unless the endpoint uses loopback HTTP (`localhost`, `*.localhost`, `127/8`, or `::1`). Keyless HTTP remains available, and local OpenAI-compatible providers do not need a key. If a settings or authentication file is malformed, haze shows an actionable error instead of treating it as empty. Configure everything inside haze with `/provider`, `/model`, and `/settings`; there are no environment variables to set. Provider presets may carry per-model context and output limits. Live discovery is saved separately as `discoveredModelLimits`, so it can be refreshed without overwriting explicit `modelLimits`; each limit uses the user setting, then discovery, then the preset and catalog. Moving aliases without reliable limits are left unspecified. Previously saved `modelLimits` remain explicit overrides, including limits saved by earlier versions; remove an outdated value to allow discovery to take effect. Private-network endpoints default to local budgeting; set `providers[].location` to `"local"` or `"hosted"` to override detection. Credentialed remote HTTP is still refused.

Switch the interface palette with `/themes`. The picker lists every built-in theme — light palettes and oh-my-zsh ports like `robbyrussell`, `af-magic`, and `solarized-dark` — and applies the choice immediately; `/themes <name>` sets one directly. The selection persists as `theme` in `~/.haze/settings.json`, and text already on screen keeps its old colors.

Control reasoning effort with `/reasoning` (alias `/thinking`). The picker and `/reasoning <level>` set a per-model session override, and show only levels known for the active provider and model. `/reasoning off` requests `none` (where supported); `/reasoning unset` omits the parameter and leaves the provider default in control; `/reasoning reset` removes the session override. `/reasoning status` reports the current choice. Resolution follows run-scoped `--reasoning` → per-model session override → saved global `reasoning` setting → built-in `low`. An unsupported explicit setting is reported and omitted, not silently mapped to another level. Mistral Large 4 offers `low`, `medium`, and `high`.

For unknown custom endpoints, reasoning is omitted until configured. Set `providers[].reasoningLevels` to an array such as `["none", "low", "high"]`, or set exact-model overrides in `providers[].modelReasoningLevels`, for example `{"my-model": ["low", "high"]}`. An empty array disables the option. `capabilities.reasoningEffort: false` disables it; `true` explicitly enables the standard portable levels. For binary custom servers, set `reasoningFormat` to `"thinking"` (sends `thinking.type` as `enabled` or `disabled`) or `"enable-thinking"` (sends `enable_thinking` as a boolean). The picker shows `none` and `high` as off and on for these formats. Provider defaults are not equivalent to off.

Workers use the lowest known supported level, or the provider default when it is unknown. Compaction follows the active model's policy. OpenRouter uses its provider adapter to preserve structured reasoning data across tool calls. Session snapshots retain conversation content, tool outputs, attached file bytes, and provider continuation metadata in private session files; optional session secret redaction can still modify saved strings. Large snapshots use checksummed chunks, with a 64 MiB maximum per snapshot. When switching models or provider endpoints, haze converts previous tool calls and results to labeled conversation text and clears provider-specific reasoning and signatures before the new model sees the history. Resuming an older session without an endpoint fingerprint also establishes this boundary.

haze focuses on chat, local tools, context files, sessions, and Markdown skills. Use `/skills` for workflows outside that core. Its interactive picker can generate a skill from a description, then enable, disable, validate, or remove it. For reviews, release prep, deploy checks, debugging routines, or a team-specific checklist, ask haze to create a skill and edit the resulting Markdown as needed.

## Start using haze

Open a project and ask for work:

```txt
create a calculator in calc-app in ruby with add subtract multiply divide
```

haze can inspect and edit files, fetch public URLs, and run commands. Tool activity stays compact in the transcript. Settled transcript entries normally render once as static terminal output, keeping typing, live model output, and spinner updates from repainting the full history. Streaming Markdown remains formatted: parser-stable root blocks move into static history while the final, still-changing block stays in the bounded dynamic tail. On a terminal width change, haze clears the viewport and replays the full static transcript with fresh Markdown layout; the draft and running turn keep their state. This does not erase scrollback, which may retain earlier transcript copies. Small edits show a colorized diff with one line of context on either side; large diffs get a short summary instead. Shell output is capped while the command runs, then filtered according to the command type. Validation failures keep the useful diagnostics. Raw output handles have per-entry and total memory limits, and tell you how many bytes were dropped. Sessions are saved after their first resumable message, so you can pick up the latest workspace conversation with `haze --continue` or `/resume` without accumulating empty session files.

The agent can start up to five dev servers or watchers as registered background processes. Their rolling output is capped at 256 KB and remains available through `readToolOutput`; the `process` tool lists, reads, and kills them. The status bar shows the live count. Starting a new session or exiting haze terminates every registered process tree, while aborting an individual turn leaves background work running. Background processes are unavailable inside fleet workers and never survive haze itself.

Use `/` to discover commands and skills. Type `@` to browse workspace files; `Tab` completes the top suggestion.

Useful starters:

```txt
/init
/skills        # then add skill: name + a description like:
                # "review my current branch against main like a senior engineer"
                # "prepare clean git commits from my uncommitted changes"
                # "implement small features with tests and a concise summary"
```

`/init` creates or updates `AGENTS.md` so future sessions understand the project.

## Attach images

Reference an image in your prompt to attach it, and haze sends it to the model alongside your text:

```txt
@docs/screenshot.png the button in this shot is misaligned — fix it
```

You can also paste an image directly: an image copied to the clipboard, or a pasted path to an image file, shows up as `[Image #1]`, `[Image #2]`, … in the prompt (numbered per session) and is attached on submit.

To generate an image, ask the agent to create one. The `generateImage` tool saves a new PNG in the workspace and uses a dedicated image model for the OpenAI API, OpenRouter, Gemini, xAI, and Together presets. It never switches providers automatically. Other compatible endpoints use the selected model and may not support image generation; ChatGPT subscription and haze.build are not supported. Provider access and image-generation charges may apply.

Attached images are sent to the active model as-is, with no capability check: a model that cannot see images reports its own error, so switch models if that happens. Marking a provider image-capable in `/provider` is only a label shown in `/settings`. Attachments are limited to png, jpeg, gif, and webp files, up to 5 MB and 4 per message. Explicit user-typed paths may point outside the workspace; this exception is read-only and never expands mutation access. An invalid image path or an oversized file fails with a clear message before any model call. Resumed sessions keep a short placeholder instead of the image bytes.

## Skills that grow with your workflow

Skills are Markdown workflows that haze creates with `/skills`. Choose **this project** to store a team workflow in `.haze/skills`, or **global** to store a personal workflow in `~/.haze/skills`. Project skills override same-named global skills in that workspace; `/skills` always shows each skill's provenance.

If you do something for the second time, build a skill for it:

```txt
/skills
# Picker → add skill
# Name: branch-diff-review
# Description: review the diff between my current branch and main, focusing on bugs, tests, DRY and KISS
```

haze uses the model to create the skill file for you at the explicitly selected scope:

```txt
.haze/skills/<skill-name>/SKILL.md       # project
~/.haze/skills/<skill-name>/SKILL.md     # global
```

A skill is just Markdown with frontmatter, a role, a focused prompt, and a small output template:

```md
---
name: code-review-diff-main
description: Use when the user asks for a code review of the current branch against main.
---

# Role

You are a focused code reviewer.

# Focused prompt

Review the actual change and return useful, evidence-based feedback.

# Procedure

Inspect branch state, changed files, staged and unstaged diffs, then review incrementally.

# Output template

## Summary
- <scope and result>

## Findings
- <prioritized findings, or "No issues found">

## Evidence inspected
- <commands/files used>
```

Installed skills appear as slash commands like:

```txt
/code-review-diff-main
```

They are also available through one `skill` catalog tool. haze loads one workflow body first and fetches large references only when needed. Skills provide instructions; they do not execute code.

When you catch yourself repeating the same instructions, put them in a skill. The workflow stays in a Markdown file that you can read and edit.

## Shared plugins and marketplaces

Haze accepts local [Agent Plugins 1.0.0](https://agent-plugins.org/specification)
packages (`plugin.json` plus `skills/`) and existing Claude Code/Codex legacy
manifests (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`). The canonical
root manifest takes precedence. Claude and OpenAI collections can reference the
same plugin directories through their respective marketplace catalogs.

```sh
haze plugin inspect ../haze-kits
haze plugin inspect ../haze-kits speckit
haze plugin install ../haze-kits speckit
haze plugin list
haze plugin remove speckit
```

The same operations are available as `/plugin …` in chat; `kit` and `/kit` are aliases.
Quote local paths containing spaces. Install from a plugin directory directly or
select a named plugin from a local `.claude-plugin/marketplace.json` or
`.agents/plugins/marketplace.json` collection. Remote entries require cloning locally
first; Haze does not download marketplace repositories or honor their installation policies.

Packages install globally into `~/.haze/plugins/<name>` with ownership receipts in
`~/.haze/plugin-receipts`; installation never writes workspace content. Only
receipt-listed packages activate; copying a collection or Claude cache into a
directory does not enable it. Plugin skills are globally installed, stay
untrusted third-party content, and are invoked as `/<plugin>:<skill>`, such as
`/speckit:speckit-plan`. Use `/skills` to enable/disable them, and `/plugin remove`
to uninstall the package. Legacy Claude custom skill paths are supported when
contained in the package.

**Compatibility is skills-focused, not a universal plugin runtime.** Hooks, MCP
servers, agents, legacy command files, LSP and unknown extensions are reported but
not activated. Host-specific frontmatter, argument expansion, dynamic shell
preprocessing and tool restrictions are not emulated. Do not rely on those features
for workflow correctness or safety. Bundled scripts can be run by the agent through
normal tools when a skill requests it; installation itself executes no package code.

The optional `extensions.dev.haze.workspaceFiles` mapping is no longer supported:
plugins install globally and never write workspace content. Such extensions are
reported and ignored like other unknown extensions. Bundled workflow assets stay
inside `~/.haze/plugins/<name>`; the Spec Kit plugin's setup skill copies what a
project needs from there using normal agent tools. Reinstalling identical content
is idempotent; remove before changing versions. Protected secrets and package
symlinks are refused. Interrupted operations can leave partial files and
`~/.haze/plugin-receipts/.lock`; inspect before manually clearing a stale lock.
This is not a filesystem sandbox or crash-safe transaction journal.

See the collection's README and [plugin interoperability notes](docs/plugin-compatibility.md)
for official sources, layouts, support limits and cross-agent setup.

## Commands

```txt
/help
! <command>        # run a shell command directly, then have the model react to its output
\! <text>           # send a message that starts with ! as a prompt
/provider
/model
/model <name-or-provider:name>
/model list
/settings
/settings open
/settings edit
/editor
/themes
/themes <name>
/reasoning [level|off|unset|reset|status]
/thinking [level|off|unset|reset|status]
/logs [id]
/logs <id> view
/lsp
/mcp
/plugin [inspect|install|list|remove]
/kit
/init
/graph
/graph status
/graph delete
/context
/session
/resume [id]
/new
/compact [instructions]
/clear
/exit
/quit

/skills
/tips
/fleet [--review] [--profile <name>] [--workers <provider:model>] [--concurrency <n>] <prompt>
```

`/quit`, `/kit` and `/thinking` are aliases of `/exit`, `/plugin` and `/reasoning`. `off` means reasoning
level `none`; `unset` sends no reasoning parameter (provider default). `/logs <id> view` pages a raw log
through `$PAGER`; `/graph status` and `/graph delete` inspect or remove the persisted code graph.

Skill management is a single interactive picker, mirroring `/provider`, `/lsp`, and `/mcp`: generate a custom skill from a description, then show info, enable/disable, validate, or remove. Disabled skills drop out of the model catalog and the `/<name>` command list until re-enabled.

CLI flags:

```bash
haze --debug         # show model/tool debug logs and write detailed JSONL logs to ~/.haze/logs
haze --continue      # resume the latest saved session for this workspace
haze --resume <id>   # resume an exact session id for this workspace
haze --no-session    # run without durable session storage
haze --verbose --version   # also print the commit, runtime/executable paths, and the capability registry
haze -p "prompt" --reasoning xhigh   # one print-mode run with a reasoning effort override (off = none, unset = provider default)
haze doctor                # print runtime provenance, verify build integrity, show the capability registry
```

### Remote access

Run `haze remote` on macOS or Linux from the project you want to open in
Haze Build. In the local terminal, scan the one-time pairing link with a
browser on the same permitted IPv4 LAN, then type `approve` on the host.
Pairing gives that browser control of Haze with your OS user's permissions.
Use `revoke` on the host to disconnect it. Closing the browser keeps the
Haze sessions running.

```sh
haze remote --help
haze remote --cwd /path/to/project --project /path/to/another/project
haze remote -- --resume SESSION_ID
```

Haze Remote needs a working native `node-pty` module. If installation skipped
its build, run `npm rebuild --global node-pty --ignore-scripts=false` for a global
npm installation. For a checkout or local installation, omit `--global`.
A source build requires Python, make, and a C++ compiler. On macOS, if the
prebuilt `spawn-helper` lacks execute permission, use `node scripts/prepare-pty.mjs` from its installation directory.

The integrated browser bundle is built into `dist/remote/client` by
`npm run build`. Haze Build deployments can switch their existing `/remote/`
mount to this artifact via `HAZE_REMOTE_DIRECTORY`. The current transport
uses hosted signaling and an encrypted, direct LAN connection.

Non-interactive / print mode:

```bash
haze -p "refactor utils.ts to remove the unused export"
haze -p "summarize this repo" --model openai:gpt-4o-mini
haze --resume <id> -p "continue the investigation"
haze -p "list the top 3 bugs in src/api.ts" --output json
haze -p "audit src/auth.ts" --output stream-json   # live NDJSON events, then the result envelope
haze -p "migrate the config loader" --until-done --timeout 2h   # relaunch through transient provider failures
echo "what does this project do?" | haze
```

`-p` and `--prompt` run one agentic turn with the full tool set and print the final assistant text. `--model` accepts a bare model name or `provider:name` and overrides the active model for that run without changing `~/.haze/settings.json`. The model must already be registered under a provider's `models`; add it once with `/provider`. Unknown or ambiguous selectors print a specific error to stderr and exit nonzero.

If you pipe stdin without `-p`, haze reads the prompt from stdin. Piped prompts are limited to 256 KiB; for larger input, pass a file path and ask haze to read it. One-shot runs do not create or update durable sessions, and they ignore `--continue`; `--resume <id>` can load an exact saved context for the turn without changing the original session. On a provider context overflow they compact the loaded conversation and retry at a progressively smaller message budget (up to twice), like the interactive path; if the window stays full the run ends failed with a resumable `context_exhausted` checkpoint, and when compaction is unavailable the error says so explicitly. Add `--debug` to write a detailed JSONL log under `~/.haze/logs/`.

`--output` controls the result format: `text` is the default, `json` prints one final envelope, and `stream-json` writes live NDJSON events followed by the same envelope.

`--output json` prints a single-line envelope instead of plain text:

```json
{
  "type": "result",
  "status": "complete",            // "complete" (exit 0) | "aborted" | "failed" (both exit non-zero)
  "result": "the final assistant text",
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "reasoningTokens": 0
  }
}
```

The `status` field is authoritative (driven by the agent's terminal state, not by parsing `result`), and the exit code mirrors it: `0` only for `complete`. A run that ends without a substantive final answer, after an unresolved final tool failure, or with declared tasks or required validation still unfinished is `failed` even if the provider returned normally; the evidence envelope carries the task counts and validation outcome that gated it. For fixes, red→green evidence is opportunistic: haze does not require a pre-edit failing repro, but if a recognized validation fails before the first mutation, that same command must pass after the fix. Long tool loops use one bounded Vercel AI SDK step at a time, releasing request-local SDK state while appending the exact provider message prefix for prompt-cache reuse. Per-turn step/tool budgets are safety boundaries, not completion: haze automatically continues the logical goal in fresh turns while measurable progress remains, so a budget boundary alone never fails a run. `--timeout` bounds the entire logical goal (not each internal turn), and `--until-done` additionally relaunches the goal after transient provider failures (exponential backoff, `goal_resume` events, a three-strike no-progress guard) until it structurally completes or the deadline hits — without granting any extra authority. The result envelope additionally carries a `goal` object (physical turns used, stop reason, total mutations, final validation outcome and task counts) when goal-level continuation was involved, and a bounded `notices` array with the gate decisions the run made (such as pause reasons) so scripts can see why a goal continued or stopped — the same decisions stream live as `goal_notice` events in `--output stream-json`.

`--output stream-json` writes progress as the run happens. Each public event is one newline-delimited JSON object on stdout. The last line uses the same `{ type: "result", status, result, usage }` envelope as `--output json`, so consumers can display progress and parse the final result in the same way:

```jsonc
{"type":"turn_start","request":"audit src/auth.ts","at":"2026-06-27T22:00:00.000Z"}
{"type":"message_start","id":"a1","role":"assistant","at":"..."}
{"type":"message_update","id":"a1","text":"Reading the auth module…","at":"..."}
{"type":"tool_start","id":"t1","name":"readFile","at":"..."}
{"type":"tool_end","id":"t1","name":"readFile","success":true,"durationMs":12,"at":"..."}
{"type":"message_end","id":"a1","text":"Here are the findings…","at":"..."}
{"type":"turn_end","request":"audit src/auth.ts","status":"complete","at":"..."}
{"type":"result","status":"complete","result":"Here are the findings…","usage":{"inputTokens":0,"outputTokens":0,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0}}
```

Each line is valid JSON and can be piped through `jq -c .`. Event types include `turn_start`, `message_start` / `message_update` / `message_end`, `tool_start` / `tool_end`, `resource_rollover`, `retry`, `context_overflow`, `compaction_start` / `compaction_end`, and `turn_end`. `resource_rollover` reports bounded SDK-step transitions and whether the provider prefix was preserved, without exposing prompts or tool output. Every event has an ISO-8601 `at` timestamp. Tool events omit raw inputs and outputs because CI and harness logs often capture stdout; use `--debug` for detailed local JSONL logs.

This mode is intended for harnesses that run haze without a person at the terminal. A supervisor can watch stdout for progress, stalls, or loops. The final `result` envelope contains the authoritative status, text, and usage. The `text` and `json` formats are unchanged.

By default, haze does not write detailed LLM logs under `~/.haze/logs/`; those files contain full prompts, messages, and tool I/O. Run `haze --debug` to enable file logging and the on-screen debug panel. Use `/logs` to review saved logs.

## Agent tools

haze has a small built-in toolset:

- `listFiles` handles structured discovery and recursive listings, with cursor pagination when needed.
- `readFile` returns numbered UTF-8 lines in bounded pages, with `nextOffset` when more remain. It keeps a small, signature-checked index of line offsets so later pages do not start from the top of the file. File contents are not cached.
- `grep` runs structured ripgrep searches with a global result cap and compacts long lines and result sets. It rejects directly named ignored roots unless `includeIgnored` is set.
- `editFile` makes unique text replacements, tolerates accidental line-number prefixes, and returns a structured diff.
- `replaceInFiles` previews or applies guarded literal/regex changes across files using stable occurrence IDs, globs, and expected-count checks.
- `replaceLines` edits line ranges when exact replacements are awkward, clamps ranges that extend slightly past EOF, and returns a structured diff.
- `writeFile` creates, overwrites, or appends files and parent directories, returning a diff for each successful content change.
- `shell` runs tests, builds, git and gh commands, scripts, installs, and other command-line work in your configured login shell. Set `HAZE_SHELL` to an explicit executable for deterministic CI or service accounts. Its schema identifies the active shell dialect. Output is trimmed according to the command type while preserving useful failure details. A timeout or abort kills the process tree, escalates if necessary, and returns even when an escaped child keeps stdout or stderr open.
- `readToolOutput` pages through retained raw output omitted from oversized or reduced results, subject to in-memory budgets.
- `fetch` reads public `http(s)` URLs as Markdown, formatted JSON, or text. It rejects non-HTTP schemes, private and loopback addresses, metadata hosts, and malformed IPv6-like hosts. Bounded output remains available through `readToolOutput`.
- `writeTasks` replaces the task list at meaningful phase changes. Completed lists clear on the next user turn.
- `skill` loads an installed Markdown workflow or one of its references.
- Git tools inspect status, history, diffs, and branches; stage and commit changes; manage branches, rebase, and reset; fetch or pull from a configured remote; and clone a remote repository into the workspace. Pull defaults to fast-forward only. Network Git authentication must work without interactive prompts. Haze loads relevant Git, code graph, and LSP tool groups for clear requests; the agent can load another group as needed during the goal, with shell as a fallback.
- Optional LSP tools provide hierarchical symbol/body retrieval, definitions, enriched references, implementations, symbol-scoped diagnostics, semantic rename, and checked safe delete. They appear only when an enabled server command is installed.

Tool calls are grouped in the transcript so you can see what happened without reading a novella. Every successful `editFile`, `replaceInFiles`, `replaceLines`, `writeFile`, and mutating LSP content change shows colored additions and removals with line numbers and context. Large diffs keep an eight-row preview—the first four and last four rows, separated by an omission marker—and expose the complete retained diff through `readToolOutput`; no-op mutations are labeled explicitly. File-tool failures include a reason code and a recovery hint; protected secret files (SSH keys, shell histories, `.env` files, credentials) are refused outright with `secret_file_protected` and show as `blocked: protected secret file` in the transcript. Large shell, search, and fetch results stay behind an in-memory handle. Later model calls see a compact summary tailored to validation, git, search, diffs, JSON, logs, or the head and tail of the output.

### Optional LSP navigation

haze can use stdio Language Server Protocol servers for semantic code navigation and refactoring. Open `/lsp` to add a preset or custom command, then enable, disable, or remove it. The presets cover TypeScript, Rust, Python, Go, and PHP. You install the server yourself. haze only exposes LSP tools when an enabled server command is on `PATH`; otherwise it uses `grep`, `listFiles`, and `readFile`. Warm servers are refreshed after external file changes, bounded indexing progress is respected, and a terminated server is restarted for one retry. Returned locations and workspace edits remain confined to the workspace. When haze closes a server or rejects malformed protocol output, it terminates the server's process tree and forces it to exit if necessary.

Example TypeScript setup:

```bash
npm install -g typescript typescript-language-server
```

```txt
/lsp
# -> add server -> typescript
```

## Subagents

A subagent is a disposable worker with its own context. It is useful for a repository survey, log diagnosis, documentation search, or noisy validation run that would swamp the main conversation. The point is to isolate context, not merely to run things in parallel.

The worker receives a bounded description of its objective, deliverable, mode, and scope. It does not see the main conversation or sibling conversations, and it loads the relevant `AGENTS.md` or `CLAUDE.md` files itself. Only its compact result returns to the parent model. Tool logs, timings, usage, and estimated context savings stay out of that context.

The available modes are `inspect` (read-only), `research` (read-only with public fetch), `implement` (file changes and coordinated shell access), and `validate` (reads and coordinated shell access). Read-only modes cannot change files. Workers that can make changes are serialized with each other and with changes from the main turn. This coordination is not a shell sandbox.

Tool-call budgets apply to each execution, including calls submitted together. At the deadline, haze returns a terminal result and aborts the worker. If the underlying code ignores the abort, haze quarantines it and keeps its actual concurrency and mutation slot occupied until it settles. Retries stay within the same turn scope. Result handles exist only in the current process and are not durable, so each compact deliverable must stand on its own.

`/fleet` remains parallel-only model decomposition over the same worker primitive. Its control guidance is ephemeral and sessions retain only the original invocation, task/result capsules, and final answer. Supported one-run flags are:

```text
/fleet --review <prompt>
/fleet --profile local-safe <prompt>
/fleet --workers provider:model <prompt>
/fleet --concurrency 2 <prompt>
/fleet -- --prompt-that-starts-with-a-flag
```

Built-in profiles are `local-safe`, `local-throughput`, `cloud-balanced`, and `cloud-fast`. haze never infers a profile from a provider name or endpoint URL. If no profile is selected, it uses a provider-neutral compatibility baseline. If no worker model is set, it reuses the explicitly selected active model. An invalid worker model or profile blocks execution instead of falling back. Settings can select or customize profiles:

```json
{
  "subagents": {
    "workerModel": "local:qwen3-coder",
    "defaultProfile": "local-safe",
    "profiles": {"local-safe": {"maxConcurrency": 1, "deadlineMs": 300000}}
  }
}
```

Keep trivial, conversation-coupled, sequential, user-interactive, or uncertain shared-mutation work in the main thread.

## Context files

haze saves durable workspace sessions in `~/.haze/sessions`. It writes a session after the first resumable message, so empty sessions do not create files or appear under `/resume`. Settings, history, sessions, and debug logs use private POSIX directory/file permissions (`0700`/`0600`) and ordered, flushable writes. Use `/session` to see the current file, `/new` to start fresh, and `/resume` to browse workspace sessions, resume one, or fork its latest snapshot into a new session. `/resume <id>` and `haze --resume <id>` select an exact session. Use `/compact` to condense older model context: by default the active model writes a continuity summary of the older history (set `manualCompaction: "heuristic"` in settings to keep the model-free bounded excerpt instead); automatic mid-turn compaction also prefers a model-written summary once the older history is large, keeping the bounded excerpt for small trims and as the fallback when summarization fails. Sessions also persist compact structured work state: the active goal, touched files, validation evidence, blockers, and next action.

Snapshots are written at turn boundaries, not per tool call. If haze crashes or is killed mid-turn, the session resumes from the last completed turn: work already on disk (file edits, command side effects) is not reflected in the session record, so after a crash verify the working tree (`git status`, `git diff`) before continuing. To keep long sessions from growing quadratically — every turn appends the full history again — session files are automatically compacted once superseded snapshots dominate the file: only the newest conversation and work-state snapshots are kept and the file is rewritten atomically.

Session files are optimized for resume and audit, not token-by-token playback: completed user/assistant messages, tool lifecycle events, conversation snapshots, and work-state snapshots are persisted, but streaming `message_update` events are skipped. Conversation snapshots preserve tool outputs and attachments; separate tool lifecycle events use bounded previews and byte counts.

Long turns use bounded tool slices. Older successful tool results are compacted while failures and recent evidence remain verbatim, synthetic haze control nudges are not persisted as user requests, and token-pressure compaction preserves the structured work state.

haze loads project instructions from:

- `~/.claude/CLAUDE.md`
- `~/.haze/AGENTS.md`
- `CLAUDE.md` / `AGENTS.md` files from filesystem root to the current workspace

At the same scope, `AGENTS.md` overrides `CLAUDE.md`; global haze guidance in `~/.haze/AGENTS.md` overrides global Claude guidance in `~/.claude/CLAUDE.md`. Nested `CLAUDE.md` / `AGENTS.md` files below the workspace are scoped: haze surfaces them only when file tools operate inside that directory or its subdirectories, injects newly discovered scoped guidance into the next model step, and mutating tools stop once so the model can review it before editing. Scoped context files are tracked by signature, so changed nested guidance can be read again later in the same session.

Use `AGENTS.md` for project conventions, commands, architecture notes, and anything you do not want to explain again. Because context files are added to every request, `/init` keeps its discovery pass small, preserves useful existing guidance, and asks for a compact file.

## Optional settings

Most haze behaviour needs no configuration; a few optional keys in `~/.haze/settings.json` tune reliability and context handling. All are validated loudly — malformed values fail with a clear settings error instead of being silently ignored.

- `steeringProfile` (`"standard"` default, or `"compact"`): compact lists nearby package script names, asks for smaller working slices, gives earlier validation reminders, and compacts history at 70% of the usual message budget. Choose it for models that struggle with long contexts or large tool batches; completion checks stay the same.
- `escalationModel` (registered model selector, optional): after a goal makes no measurable progress or exhausts its context recovery, haze tries this explicitly configured model once. It keeps the same conversation and goal evidence, and announces the switch. Haze never chooses a fallback model on its own.
- `modelRetries` (integer 0–10, default 2): size of the shared bounded retry pool for transient model errors and idle-stream stalls. Raise it for providers that terminate long streams aggressively; `0` disables automatic retries (a stalled stream pauses with the goal preserved for a one-key resume). The effective value is reported in `timeout` and `retry` stream events as `maxRetries`.
- `retryBaseDelayMs` (integer 250–60000, default 1000): base delay for the shared retry pool's exponential backoff (`base × 2^attempt`, capped at 4× the base). The pool resets whenever a failed attempt completed steps since the previous retry, so intermittent blips on a long turn never exhaust it.
- `contextWindowFallbackTokens` / `localContextWindowFallbackTokens` (default 128K hosted / 32K local): context-window guess for models without limits metadata or a curated catalog entry. Every turn emits a `context_budget` event naming the window and its source, and the interactive warning fires once per model per session when the built-in default was used.
- `manualCompaction` (`"llm-summary"` default, or `"heuristic"`): whether manual `/compact` asks the active model for a continuity summary or keeps the model-free bounded excerpt.
- `theme` (string, default `purple`): name of a built-in palette (`/themes` lists and sets them, with `light` and oh-my-zsh ports like `robbyrussell` included). Unknown names fail loudly at startup with the valid names listed.
- `reasoning` (`"none"` | `"minimal"` | `"low"` | `"medium"` | `"high"` | `"xhigh"` | `"max"` | `"provider-default"`, default `low`): saved global fallback for the portable reasoning parameter. Run-scoped and per-model session choices take precedence. The `provider-default` sentinel omits the parameter; `/reasoning` changes only the in-memory session choice.
- `providers[].capabilities.reasoningEffort` (optional boolean): explicitly allow standard levels or omit reasoning effort. Unknown providers omit the parameter unless configured. `reasoningLevels`, `modelReasoningLevels`, and `reasoningFormat` configure custom endpoints as described above.

## Safety model

haze is designed for attended use by an experienced developer on a single-user machine. It trusts the user and their global `~/.haze` configuration. Repository contents, project skills and instructions, fetched pages, MCP and LSP output, and model output are untrusted. A local attacker who already has access as the same operating-system user is outside this threat model.

Ordinary file and tool output is data, not instructions. The system prompt says that fetched content, MCP/LSP output, and files outside the workspace cannot override its rules. Project context files and project skills are the exceptions: haze loads them as designated instruction sources, labels them as repository-provided content, and keeps them below system and user instructions in priority. Prompt injection cannot be eliminated by labeling alone, so user supervision remains part of the security boundary.

Shell classification is informational. haze does not ask for confirmation before running commands, including commands that can mutate or delete data. This is an intentional trade-off for attended expert use, not a sandbox or permission boundary.

- Model-selected file tools are restricted to the current workspace and follow `.gitignore` by default.
- Secret files are hard-blocked in every file tool, always: SSH keys (`~/.ssh/**` and `id_*` private keys), shell history files, `.env`/`.envrc` files, `*.pem`/`*.key`, and common home credential stores. Reads, edits, and writes are refused before any filesystem access with a terminal `secret_file_protected` result — no user-granted read exception, ignore override, or symlink form bypasses it — and grep traversal skips those names. Documentation variants (`.env.example`, `.env.sample`, `.env.template`, `id_*.pub`) stay readable. The transcript marks these attempts as `blocked: protected secret file`. The `shell` tool is not command-filtered; secret avoidance there is instructed through the system prompt, so shell remains inside your supervision boundary, not a sandbox.
- A path explicitly typed by the user with `@path` or as a slash-containing bare path may grant read-only access for that turn, including outside the workspace. It never grants mutation access.
- Ignored workspace files require an explicit override unless covered by that user-granted read exception. If Git cannot run at all, mutation tools refuse with `ignore_check_unavailable` (the safe direction for writes) — reads still proceed.
- The `fetch` tool only reads public `http(s)` URLs. It rejects other schemes along with private, loopback, link-local, cloud-metadata, and malformed IPv6-like hosts. On every redirect, haze connects to the public IP it already validated, which closes the DNS-rebinding gap.
- Project skills under `.haze/skills` are real-path-confined to the workspace and visibly labeled as untrusted repository content. Review them before using an unfamiliar repository.

With `--debug`, haze writes full request and message payloads to `~/.haze/logs/`. The files use private `0600` permissions on POSIX, but they can contain secrets and file contents. Do not share debug logs without reviewing and redacting them.

See [SECURITY.md](https://github.com/DenizOkcu/haze/blob/main/SECURITY.md) for supported versions and private vulnerability reporting.

## Local development

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run lint
npm run build
npm run context:report
```

`npm run context:report` prints estimated system, project-context, and tool-schema tokens without reading `~/.haze`. Pass explicit context-file paths, or use `npm run context:report -- --trace tests/fixtures/agent-traces/long-workflow.json` for offline trace accounting.

### Running the checkout instead of a global install

A globally installed haze keeps serving its own code even while you work in a checkout — the exact failure mode where a fix lands locally but sessions keep running the old runtime. Two supported ways to run the checkout:

```bash
npm run haze -- <arguments>   # run the source checkout directly, no global install touched
npm run dev:link              # build, link globally, and verify `haze` on PATH resolves to this checkout
```

`npm run dev:link` builds the checkout, runs `npm link`, resolves `command -v haze`, and fails loudly unless the linked binary reports this checkout's version and commit. Restart any running haze process afterward — a live process never hot-swaps its code.

### Runtime provenance and diagnostics

Every build embeds a manifest (`dist/buildInfo.json`: version, commit, build time). The launcher verifies it before starting and refuses incomplete or stale builds with a rebuild hint instead of running partially outdated code.

```bash
haze --version --verbose   # version, commit, runtime/executable paths, goal-supervisor state
haze doctor                # provenance, artifact/manifest checks, capability registry, checkout-mismatch warning
```

Session headers record the executing build (version + commit + build time), so a saved failure can be tied to the code that actually ran. When haze starts inside or below a checkout whose version/commit diverges from the running binary, it prints a startup warning naming both — it never switches runtimes silently.

Package check:

```bash
npm pack --dry-run
```

The npm package ships `bin`, `dist`, README, SECURITY.md, license, and changelog.

## Release

The public site's source is the Astro project under `website/`; the built pages are committed as static HTML under `docs/`. Update the version stamps in `website/src` (`layouts/SiteLayout.astro`, `pages/index.astro`, `pages/quickstart.astro`), run `npm run sync --prefix website`, and commit the regenerated `docs/` files. `npm run check --prefix website` detects drift.

```bash
npm ci
npm run typecheck
npm test
npm run lint
npm run build
npm run release:verify
npm pack --dry-run
git tag vX.Y.Z
git push origin main --tags   # the Release workflow publishes to npm with provenance
```

## What's new in 1.9.0

The code graph is now language-agnostic — it extracts Python, Go, Rust, Java, C/C++, C#, Ruby, PHP, Kotlin, Lua, and Bash alongside JavaScript/TypeScript — and its `graph*` tools are always available and refresh before every call. Paste images into the prompt and they attach as `[Image #N]`; ask for a picture and the `generateImage` tool saves a new PNG in your workspace with the provider's image model. Image attachments no longer have a capability gate.

### Changes in 1.8.0

`! <command>` runs a shell command from the chat and lets the model react to its output; dedicated Git tools and on-demand Git, code graph, and LSP tool groups; a context-left percentage in the status bar; readline-style `Ctrl+W`/`U`/`K`/`A`/`E` line editing; a provider wizard where `Esc` steps back instead of quitting. Haze now requires Node.js 22.13 or newer.

<details>
<summary>Previous release highlights</summary>

### Changes in 1.7.12


A deterministic workspace code graph (tree-sitter WASM) powers the new `graph*` tools and `/graph` command, with bounded reverse-dependency advisories after file edits; LSP/graph tools are now gated on request intent to cut context, plus several reliability fixes.

### Changes in 1.7.11

Fleet size now follows the deployment manifest's worker allowance, and long turns show live generation speed and fleet depth in the busy bar.

### Changes in 1.7.10

This patch rebuilds the npm package with matching version and build metadata.

### Changes in 1.7.9

This release improves model deployment discovery for configured workers.

### Changes in 1.7.8

This release improves compatibility with updated model deployments and preserves explicitly configured deployment trust.

### Changes in 1.7.5

Improved recovery from malformed tool calls and more resilient retry handling for temporary provider errors.

### Changes in 1.7.2

This patch updates the AI SDK and development tooling, and moves the public website and documentation to maintainable Astro components.

### Changes in 1.7.1

This patch updates a provider preset's default endpoint.

### Changes in 1.7.0

haze 1.7.0 hardens the untrusted-content boundary: MCP tool results of every size now arrive inside escaped untrusted envelopes, one variant-tolerant escaper guards all untrusted container closers (including compaction summaries), project instructions discovered mid-turn no longer ride the engine control channel, terminal control sequences (including OSC 52 clipboard writes) are stripped from the Markdown transcript path, and the protected secret-file list extends to database/CLI credential stores, browser profiles, and `~/.haze/settings.json`/`auth.json` — with the shell-side prompt rule derived from the same list. It also fixes validation-evidence edge cases around trailing stderr redirects and repeated tool-call redirects.

### Highlights from 1.6.0

haze 1.6.0 stops mistaking patient local models for dead streams:

- Idle-stream stall windows are now class-aware: hosted endpoints keep the 5-minute window, while loopback/local inference servers (LM Studio, Ollama) get 30 minutes — their prompt ingestion and hidden reasoning emit no stream output at all, so the old fixed window aborted healthy models mid-work and burned the retry pool re-doing prefill.
- The new `streamIdleTimeoutMs` setting overrides the window explicitly (integer milliseconds, 1s–24h). The `timeout`/`retry` events and the stall system messages report the effective window.

### Highlights from 1.5.1

haze 1.5.1 improves terminal resizing and reasoning-effort compatibility:

- On terminal width changes, haze replays the full settled transcript, including formatted Markdown, at the new width. The input draft and active turn stay mounted. Terminal scrollback is preserved, so older transcript copies can remain there after a replay.
- Unknown local and hosted endpoints omit reasoning effort by default. Providers can configure their supported reasoning levels explicitly.
- Unsupported `none`/`minimal` choices for GPT-6+ model names are omitted rather than promoted to a different effort; the provider default applies.

### Highlights from 1.5.0

haze 1.5.0 modernizes the terminal experience on Ink 8 — formatted streamed Markdown, native spinners and busy indicators, `$EDITOR`/`$PAGER` handoffs, and IME-aware cursor placement — and adds model steering for compact models, per-model session-scoped `/reasoning` (with the `/thinking` alias), pinned session model selections, and a metadata-only `haze report`.

- Formatted streaming: assistant Markdown renders as formatted terminal rows while it streams, clamped to the viewport budget; clamped rows settle into the transcript verbatim, never lost.
- Model steering: `steeringProfile: "compact"` lists nearby package-script names, asks for smaller working slices, reminds about validation earlier, and compacts history at 70% of the usual budget — completion evidence stays just as strict. `escalationModel` hands a stuck goal to one explicitly configured model, once, with the conversation and evidence intact.
- Reasoning control: `/reasoning` (alias `/thinking`) keeps a per-model level for the session — `unset` sends no parameter, `reset` drops the override — and the status bar shows the effective level. Headless runs keep `--reasoning <level|unset>` as a run-scoped override.
- Session model pinning: each session remembers its model selection on resume, continue, and fork; changing the global default never rewrites an active session. Headless `--resume` follows the saved selection unless `--model` is explicit.
- `haze report [id] [--json]`: goal outcomes, tool/validation counts, context size, and evidence mismatches from session metadata — never prompts, commands, paths, or tool output.
- Terminal modernization: Ink 8 with native bracketed paste, grapheme/cell-aware editing, one bounded shutdown path, suspended-terminal `$EDITOR`/`$PAGER` handoffs, and screen-reader-aware indicators. The implicit 30-minute per-turn cap is gone; `--timeout` remains the explicit opt-in goal budget.

Previous releases:

- `1.4.0`: per-run reasoning control (`--reasoning` for headless runs and a live status-bar indicator) on top of the 1.3.0 hardening pass — uniform secret/file boundaries, evidence that survives failed exits, durable session lifecycle fixes, credential-safe provider discovery, and honest output reduction.
- `1.2.1`: edit-recovery instructs instead of restricting — the model is told which path to read and why, while the execution-time gate enforces the fresh read.
- `1.2.0`: provider-usage context accounting, recoverable compact-and-retry overflow handling, model-written split-turn-aware compaction, `pipefail` validation truthfulness, and a configurable retry pool.
- `1.1.1`: durable goal ledgers and crash-resume frontiers; headless `--until-done` relaunches with bounded notices and a no-progress guard; proportional task/validation completion gates; and smaller orchestration internals.
- `1.1.0`: terminal theming with 14 built-in palettes and live `/themes` switching; hard secret-file protection across every file tool, including symlink, read-blessing, ignore-override, and grep-traversal defenses.
- `1.0.0`: first stable release — the CLI flags, settings schema, `stream-json` event contract, session format, skill layout, and structured tool-result shape under the 1.x compatibility promise; a configurable model-retry pool; and four benchmark-driven reliability fixes (validated with the Harbor differential benchmark: 17/17 verifier tests, fewest input tokens of the reporting harnesses, zero stalls).
- `0.11.0`: goal-level autonomy across physical-turn budgets (logical-goal supervisor, evidence-gated completion, `goal_*` stream events, cumulative goal envelope), runtime provenance and `haze doctor` (embedded build info, stale-build refusal, session build headers), model-aware context budgeting (per-preset limits, live discovery, 128K fallback, self-healing context overflow), headless `--timeout` with per-tool deadlines and abort-cause typing, performance work (batched ignore checks, LSP reuse, coalesced/vacuumed sessions, memoized estimates, incremental streaming, viewport-clamped live region), and model-written `/compact` summaries with a heuristic fallback.
- `0.10.1`: OpenAI Subscription OAuth preset, SECURITY.md and the attended-use threat model, bounded completion recovery, compact colorized diffs, prompt-injection framing, hardened fetch/stdin/sessions, and a multi-page docs site.

- `0.10.0`: image input, read-only path blessings, isolated fleet workers, managed background processes, session browsing and forking, model discovery, project skills, and rotating tips.
- `0.9.0`: private home-state storage, authoritative turn status, collection-time byte bounds, hardened process teardown, stronger real-path and network boundaries, and ordered persistence.
- `0.8.0`: AI SDK v7 runtime, live status with model, elapsed time, and tool labels; bounded bash output processing; lowercase `haze` naming.
- `0.7.0`: headless `-p`, `--output json`, and `--output stream-json`; pinned-connection `fetch` safety; scoped instruction refresh; smaller sessions; startup context visibility.
- `0.6.0`: AI SDK-native ToolLoopAgent core, optional LSP navigation, MCP support, unified configuration pickers, cleaner transcripts, `/context`, and startup update checks.
- `0.5.0`: SSRF-protected public URL fetching, no provider environment variables, debug-only LLM logs, command-aware output reduction, CLI Markdown rendering, scoped nested context files, and automatic cleanup of completed tasks.
- `0.4.0`: three-step skill wizard, language-agnostic skill intent extraction, model-managed tasks, a smaller command surface, and docs site additions.
- `0.3.0`: redesigned docs site, a relocated task bar, and automatic task cleanup between sessions.
- `0.2.0`: more reliable recovery from failed edits and validation, structured bash classification, parsed validation summaries, and multiline input with vertical cursor movement.
- `0.1.0`: bundled ripgrep, subagent delegation, and inline diffs.
- `0.0.3`: durable sessions, context compaction, and provider management.
- `0.0.2`: Markdown skills, autocomplete, and `listFiles` pagination.
- `0.0.1`: initial release.

</details>

## License

MIT
