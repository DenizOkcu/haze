import type {ToolSet} from 'ai';

export const DEFAULT_MAX_OUTPUT_TOKENS = 16384;
/** Keep generated file payloads comfortably below a model's output-token ceiling. */
export const WRITE_FILE_CHUNK_BYTES = 16 * 1024;
/** Built-in idle-stream stall window for hosted endpoints (`streamIdleTimeoutMs` setting overrides). */
export const IDLE_TIMEOUT_MS = 5 * 60_000;
/**
 * Built-in idle-stream stall window for loopback/local inference servers.
 * Their time-to-first-token includes prompt ingestion and hidden reasoning
 * with zero bytes emitted — LM Studio and Ollama send no SSE keepalives — so
 * a healthy local model is indistinguishable from a dead stream for minutes.
 * Aborting and retrying would discard the prefill work and re-do it, so the
 * local default is deliberately patient; a genuine local hang is better
 * resolved by the user than by three wasted re-prefills.
 */
export const LOCAL_IDLE_TIMEOUT_MS = 30 * 60_000;

/**
 * Effective idle-stream stall window: the explicit `streamIdleTimeoutMs`
 * setting wins; otherwise patient providers (see `usesPatientIdleWindow`)
 * get the patient local default and the rest the hosted one.
 */
export function resolveStreamIdleTimeoutMs(setting: number | undefined, localProvider: boolean): number {
  return setting ?? (localProvider ? LOCAL_IDLE_TIMEOUT_MS : IDLE_TIMEOUT_MS);
}

/**
 * Patient idle class: loopback/local inference servers and native haze.build
 * deployments. The native server's silent prompt ingestion and hidden
 * reasoning look identical through a remote HTTPS proxy — no SSE keepalives
 * either way — so its URL class must not decide the stall window.
 */
export function usesPatientIdleWindow(localUrl: boolean, providerKind: string | undefined): boolean {
  return localUrl || providerKind === 'haze-build';
}
/** Default per-tool execution deadline; an uncooperative tool cannot defer the turn indefinitely (RH-004). */
export const DEFAULT_TOOL_DEADLINE_MS = 10 * 60_000;
/** Subagents legitimately run long; give their wrapper a larger deadline. */
export const SUBAGENT_TOOL_DEADLINE_MS = 40 * 60_000;
/** Maximum accepted explicit `--timeout` value (24 hours). No deadline is imposed unless the user sets one. */
export const MAX_TURN_DEADLINE_MS = 24 * 60 * 60_000;
export const MAIN_STEP_LIMIT = 64;
export const MAIN_TOOL_CALL_LIMIT = 120;
export const MAIN_TOOL_ONLY_STEP_LIMIT = 24;
/** Per-attempt cap on repeated-tool instruction nudges; past it the tool-only/tool-call budget guards take over. */
export const REPEATED_TOOL_NUDGE_LIMIT = 3;
/** Text searches in one turn without any graph call that trigger the one-time graph navigation hint. */
export const GRAPH_NAVIGATION_NUDGE_THRESHOLD = 3;
export const BACKGROUND_PROCESS_MAX_CONCURRENCY = 5;
export const BACKGROUND_PROCESS_HISTORY_LIMIT = 20;

// Disposable worker/task-capsule limits. Keep these centralized so model-facing
// schemas and runtime enforcement cannot drift.
// Keep validation tolerant of verbose tool callers while prompt guidance asks
// models to stay below 1,000 chars. Strict 1,200-char rejection caused capable
// models to waste an entire parallel fleet wave before self-repairing.
export const SUBAGENT_OBJECTIVE_CHARS = 4_000;
export const SUBAGENT_DELIVERABLE_CHARS = 600;
// Prompt guidance asks for at most 12 concise scope hints, but tolerate a
// pre-mapped file list so verbose models do not waste a full fleet wave on a
// recoverable schema error.
export const SUBAGENT_SCOPE_ITEMS = 32;
export const SUBAGENT_SCOPE_CHARS = 240;
export const SUBAGENT_ACCEPTANCE_ITEMS = 8;
export const SUBAGENT_ACCEPTANCE_CHARS = 300;
export const SUBAGENT_MIN_STEPS = 4;
export const SUBAGENT_DEFAULT_STEPS = 50;
export const SUBAGENT_MAX_STEPS = 100;
export const SUBAGENT_DEFAULT_TOOL_CALLS = 40;
export const SUBAGENT_MAX_TOOL_CALLS = 100;
export const SUBAGENT_TOOL_ONLY_LIMIT = 24;
export const SUBAGENT_SYNTHESIS_RESERVE = 2;
export const SUBAGENT_DEFAULT_OUTPUT_TOKENS = 8_192;
export const SUBAGENT_MAX_OUTPUT_TOKENS = 32_768;
export const SUBAGENT_DEFAULT_SUMMARY_CHARS = 8_000;
export const SUBAGENT_MAX_SUMMARY_CHARS = 24_000;
export const SUBAGENT_DEFAULT_INPUT_TOKENS = 80_000;
export const SUBAGENT_MAX_INPUT_TOKENS = 400_000;
export const SUBAGENT_DEFAULT_DEADLINE_MS = 600_000;
export const SUBAGENT_MIN_DEADLINE_MS = 1_000;
export const SUBAGENT_MAX_DEADLINE_MS = 60 * 60_000;
export const SUBAGENT_MAX_CONCURRENCY = 10;
export const SUBAGENT_MAX_RETRIES = 5;

/** Default size of the shared bounded model-retry pool for transient model errors and idle-stream stalls, per turn. Configurable via the `modelRetries` setting (0 disables automatic retries). */
export const DEFAULT_MODEL_RETRIES = 2;
/** Default base delay for the shared model-retry pool backoff (`base * 2^attempt`, capped at 4× the base). Configurable via the `retryBaseDelayMs` setting. */
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
/** Each context-overflow retry multiplies the message-token budget by this factor (Pillar 1.4: 0.6 → 0.36 → checkpoint). */
export const OVERFLOW_SHRINK_FACTOR = 0.6;
/** Bounded context-overflow retries per turn before the goal checkpoints instead of hard-failing (Pillar 1.4). */
export const MAX_OVERFLOW_RETRIES = 2;
/** Older-history estimate (tokens) at which mid-turn compaction prefers an LLM-written summary over the heuristic excerpt (Pillar 1.5). */
export const COMPACTION_LLM_MIN_OLDER_TOKENS = 6_000;
/** Output cap for mid-turn LLM summarization calls; summaries never need the full response budget. */
export const COMPACTION_LLM_MAX_OUTPUT_TOKENS = 4_096;

// ── Turn-wide budget envelope ───────────────────────────────────────────────
// Values are the existing global limits — recovery slices count against these
// and must never increase them.

export interface TurnBudget {
  /** Maximum completed model steps across the whole turn (incl. recovery). */
  stepLimit: number;
  /** Maximum completed tool calls across the whole turn (incl. recovery). */
  toolCallLimit: number;
  /** Maximum completed tool-only steps across the whole turn. */
  toolOnlyStepLimit: number;
}

export function mainTurnBudget(): TurnBudget {
  return {stepLimit: MAIN_STEP_LIMIT, toolCallLimit: MAIN_TOOL_CALL_LIMIT, toolOnlyStepLimit: MAIN_TOOL_ONLY_STEP_LIMIT};
}

/** Steps still available to the turn given usage so far (never negative). */
export function remainingSteps(used: number, budget: TurnBudget): number {
  return Math.max(0, budget.stepLimit - used);
}

/** Tool calls still available to the turn given usage so far (never negative). */
export function remainingToolCalls(used: number, budget: TurnBudget): number {
  return Math.max(0, budget.toolCallLimit - used);
}

/** True when adding `extra` tool calls would meet or exceed the call budget. */
export function wouldExceedToolCalls(used: number, extra: number, budget: TurnBudget): boolean {
  return used + extra >= budget.toolCallLimit;
}

/** A recovery slice can only run if at least one step and one tool call remain. */
export function hasUsableBudget(used: {steps: number; toolCalls: number}, budget: TurnBudget): boolean {
  return used.steps < budget.stepLimit && used.toolCalls < budget.toolCallLimit;
}

/** Clamp a requested slice size to what the turn budget actually allows. */
export function clampSlice(requested: {steps: number; toolCalls: number}, remaining: {steps: number; toolCalls: number}): {steps: number; toolCalls: number} {
  return {
    steps: Math.max(0, Math.min(requested.steps, remaining.steps)),
    toolCalls: Math.max(0, Math.min(requested.toolCalls, remaining.toolCalls)),
  };
}

// ── Tool execution-boundary budget ──────────────────────────────────────────

/**
 * Marker placed on a structured tool result when the execution-boundary budget
 * blocked the call. The underlying implementation never ran, so callers (goal
 * observers, telemetry) must not treat it as a real tool failure with side
 * effects (RH-003).
 */
const TOOL_BUDGET_BLOCKED = '__hazeToolBudgetBlocked';

export interface ToolExecutionBudgetState {
  /** Number of underlying executions that have actually started. */
  started: number;
  /** Set once a call was blocked so callers can force synthesis. */
  exceeded: boolean;
}

export function createToolExecutionBudget(): ToolExecutionBudgetState {
  return {started: 0, exceeded: false};
}

/** True when a tool result is the structured "budget blocked" placeholder. */
export function isToolBudgetBlocked(output: unknown): boolean {
  return typeof output === 'object' && output !== null && TOOL_BUDGET_BLOCKED in output;
}

export interface BudgetLimit {
  state: ToolExecutionBudgetState;
  limit: number;
}

/**
 * Wrap a tool set so each underlying `execute` checks-and-increments one or more
 * shared budgets synchronously at the actual execution boundary. A model-emitted
 * parallel batch enters `execute` sequentially on the JS event loop, so no more
 * than the remaining budget can reach an underlying implementation even within
 * one batch (RH-003). Revisit if the AI SDK ever yields between queueing a batch
 * and invoking execute.
 *
 * When any supplied limit is exhausted the call is blocked: every limit is
 * marked exceeded, no underlying call runs, and a structured bounded failure is
 * returned so the SDK completes the step and the next prepareStep forces
 * text-only synthesis.
 */
export function withToolExecutionBudget(tools: ToolSet, ...limits: BudgetLimit[]): ToolSet {
  return Object.fromEntries(Object.entries(tools).map(([name, definition]) => {
    if (typeof definition.execute !== 'function') return [name, definition];
    const execute = definition.execute as unknown as (...args: unknown[]) => unknown;
    return [name, {
      ...definition,
      // Async so the wrapper always returns a thenable — outer wrappers (e.g.
      // the tool deadline) assume `execute` yields a promise — while the
      // check-and-increment below still runs synchronously at call time, so a
      // model-emitted parallel batch cannot overshoot on the event loop.
      execute: async (...args: unknown[]) => {
        for (const {state, limit} of limits) {
          if (state.started >= limit) {
            for (const entry of limits) entry.state.exceeded = true;
            return {ok: false, [TOOL_BUDGET_BLOCKED]: true, error: 'Tool-call budget exhausted; execution was blocked before the underlying tool ran.'};
          }
        }
        for (const {state} of limits) state.started++;
        return execute(...args);
      },
    }];
  })) as ToolSet;
}
