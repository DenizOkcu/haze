# src/ui/AGENTS.md

Reusable Ink components, theme, and input-buffer logic.

## Scope

- Keep reusable presentation components here (`components/*`) and CLI-specific orchestration in `src/cli/**`.
- Components should accept data/callback props and avoid importing settings/session/tool modules directly.
- `theme.ts` is the shared visual palette (vocabulary + resolver); the themes themselves live one-per-file in `src/ui/themes/` (see its AGENTS.md for converting oh-my-zsh / VS Code / Sublime themes). `terminalColors.ts` owns the OSC 10/11 terminal-default adoption/restore (and the `/themes` live re-apply); helpers are write-only so they never race Ink for stdin. Avoid hardcoded colors in components when theme values exist. Theme values use the oh-my-zsh/zsh color vocabulary (zsh color names like `cyan`, xterm-256 indices like `'214'`, or `#rrggbb` hex). Color capability is not haze's to detect: Ink routes every color through chalk, so `NO_COLOR` and `TERM=dumb` render monochrome and `COLORTERM`/`TERM` pick 256/truecolor quantization automatically (`FORCE_COLOR` wins over `NO_COLOR`, per Node) — pinned by `tests/ui/colorCapability.test.ts` (FE-16).
- `mentionDetection.ts` is the pure `@token`-at-cursor helper (`detectMentionAtCursor`) shared by `components/useInputSuggestions.ts` and the CLI's `@path` completion listing; it is what lets `ui/` stay free of `cli/` imports.
- `inputBuffer.ts` contains terminal text editing primitives independent of React where possible. `textGeometry.ts` keeps UTF-16 storage/paste offsets separate from grapheme boundaries and terminal-cell widths; use the direct `string-width` dependency for width calculations.

## Component contracts

Maintainability focus:

- UI components should render explicit props only; avoid hidden/session state that is set but never displayed.

- `Header.tsx` renders current app/session/model/status summary. Do not expose secrets.
- `TextInput.tsx` owns typed keys via `useInput` and bracketed data via `usePaste`; disabled paste is discarded without shortcut dispatch. Its optional `onImagePaste` hook (chat mode only) sees every paste first: a returned placeholder (an `[Image #N]`) is inserted instead of the paste, `undefined` inserts the pasted text verbatim; the check is asynchronous, so insertion uses the paste-time cursor clamped to the live value and is dropped if the editor became disabled meanwhile. Its explicit input/suggestion row allowances and equality-guarded demand reporting feed the whole-frame allocator. Input display sanitization never mutates submitted data, and masked values must never enter history. The slash/`@path` suggestion layers (filtering, async mention fetch with cancellation, selection state) live in `useInputSuggestions.ts`. Preserve keyboard, Tab, arrow, and Enter completion behavior covered by tests. Readline-style editing (UX-13): Ctrl+W deletes the word before the cursor, Ctrl+U clears to the line start, Ctrl+K to the line end, Ctrl+A/E jump to the line start/end. All five are scoped to the current line in multi-line drafts and handle both `key.ctrl` and raw batched control bytes; word geometry comes from `textGeometry.ts`.
- `terminalSanitize.ts` strips terminal control sequences at Ink sinks and the Markdown transcript path: CSI/OSC/DCS/APC/PM/SOS in 7-bit and C1 form, other C0/C1 and `DEL`, `U+FEFF`, and bidirectional override/isolate controls, keeping `\n` and `\t`. Input display sanitization lives in `textGeometry.ts` (`safeInputDisplay`) and never mutates submitted data.
- `MarkdownText.tsx` renders Markdown-like assistant/tool text in terminal width constraints and exposes root-level chunking for streamed assistant output. `StreamingMarkdownText.tsx` uses that same renderer offscreen to produce formatted rows before live-tail clamping; run its synchronous Ink render outside React render/commit phases. Keep rendering robust for malformed/partial Markdown from streaming models.
- `NativeIndicators.tsx` hosts the Ink-8-native activity indicators — `ActivitySpinner` (cli-spinner-compatible `dots` frames on Ink's shared animation timer), `StatusNotice` (library `StatusMessage` remapped onto the haze palette via `indicatorTheme`, never the library default colors), and the screen-reader static-glyph path. Animated components consolidate into one render cycle under `maxFps`; there are no per-spinner `setInterval` timers.
- `WizardChoices.tsx` projects the wizard's selected suggestion window into a passive `@inkjs/ui` Select: the existing input editor keeps the single keyboard owner (free-form typing, filter, Tab completion, escape paths stay intact) and no second wizard state machine or parallel key listener is introduced.
- Errors should be presented compactly without stack spam unless intentionally surfaced.

- Width-change transcript replay belongs to the CLI: only its width-keyed `<Static>` remounts. Re-render settled Markdown at the new width without resetting `TextInput` drafts or active turn state. `tests/cli/chat/resizeBoundary.test.tsx` covers replay and draft preservation.

## Markdown rendering

- Preserve support for headings, lists, blockquotes, code fences with syntax highlighting, inline emphasis/links/code, horizontal rules, and width-aware tables.
- Treat the final parsed root as unstable while streaming because later text may reclassify it as a setext heading, table, list, or fenced block. Commit only preceding roots; keep source-path leads grouped with their following code fence.
- Do not assume browser CSS/layout; Ink layout and terminal widths are the source of truth.
- Inline spans come from marked's inline lexer (`tokenizeInline` → `Lexer.lexInline`, FE-08/FE-19), flattened into `text`/`code`/`strong`/`em`/`strongem`/`del`/`link` parts so the inline pass follows the same GFM rules as the block parse (nested emphasis, `~~strike~~`, autolinks, images as `alt (src)`, escapes). Inline HTML markup is dropped, links stay plain `text (url)` (no OSC 8), and `<hr>` is sized to the content width.
- Avoid adding dependencies for small Markdown features unless clearly justified.

## Tests

Update:

- `tests/ui/inputBuffer.test.ts` for editing behavior.
- `tests/ui/MarkdownText.test.ts` for Markdown rendering and stable root-level streaming chunks.
- CLI snapshot/formatter tests if component output changes user-visible messages.
