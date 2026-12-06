/**
 * Goal policy: request-intent classification, session-goal state, and the
 * model-facing completion/continuation control prompts (CR-006 home for the
 * former `core/goal/` directory).
 *
 * Classifiers are hints, not hard authorization. Avoid preventing legitimate
 * work solely because of a heuristic. Plan-only requests should not lead to
 * source mutations unless the user asks for implementation.
 */
import {createWorkState, observeWorkToolEvent, type WorkState} from './workState.js';

// ── Request intent classification ───────────────────────────────────────────

export type RequestIntent = 'implement' | 'fix' | 'test' | 'review' | 'plan' | 'answer' | 'unknown';

export function isPlanOnlyRequest(value: string) {
  return /\b(create|make|write|draft|outline)\s+(?:a\s+)?plan\b|\bplan\s+(?:for|to)\b/i.test(value) && !/\bimplement|execute|do\b/i.test(value);
}

export function classifyRequestIntent(value: string): RequestIntent {
  if (isPlanOnlyRequest(value)) return 'plan';
  // A leading review request remains read-only unless it explicitly asks for
  // follow-on changes. Incidental terms such as "how to build" are context.
  if (/^\s*(?:please\s+)?(?:review|audit|inspect|analy[sz]e|compare)\b/i.test(value)
    && !/\b(?:,|;|and|then)\s*(?:please\s+)?(?:fix|repair|implement|build|add|create|update|change)\b/i.test(value)) return 'review';
  if (/\b(fix|repair|resolve|debug)\b/i.test(value)) return 'fix';
  // Creation verbs win over incidental words such as "run locally" or
  // "test the app" in a larger implementation request.
  if (/\b(add|create|write|implement|build|make|update|change|support|wire|document|docs|documentation|commit)\b/i.test(value)) return 'implement';
  if (/\b(review|audit|inspect|analy[sz]e|compare)\b/i.test(value)) return 'review';
  if (/\b(run|verify|check|validate)\b/i.test(value) || /\btests?\b/i.test(value)) return 'test';
  if (/\b(what|why|how|explain|tell me)\b/i.test(value)) return 'answer';
  return 'unknown';
}

/**
 * The request itself forbids edits ("do not edit any files", "read-only"). Such
 * a request is read-only Q&A even when a quoted requirement mentions adding or
 * fixing something.
 */
export function isReadOnlyRequest(value: string): boolean {
  return /\b(?:do not|don't|never|without)\s+(?:edit|modify|change|write|touch)\b|\bread[- ]only\b/i.test(value);
}

/**
 * Only broad implementation requests need a declared outcome ledger. Breadth
 * needs two or more enumerated outcomes (bullet/numbered lines) — a single
 * detailed item, however long, stays a quick focused edit. A request that
 * forbids edits never needs one: answering questions must not cost a
 * writeTasks ceremony (observed 2026-12-06: a read-only codebase Q&A was
 * classified `implement` by an incidental "I want to add" and lost two
 * continuation turns to `task_ledger_absent`).
 */
export function requiresTaskLedger(request: string, intent: RequestIntent): boolean {
  if (intent !== 'implement' && intent !== 'fix') return false;
  if (isReadOnlyRequest(request)) return false;
  const items = request.match(/(?:^|\n)\s*(?:[-*]|\d+[.)])\s+\S/g) ?? [];
  return items.length >= 2;
}

// ── Session goal state ──────────────────────────────────────────────────────

export type SessionGoal = WorkState;
export type GoalToolEvent = Parameters<typeof observeWorkToolEvent>[1];

function shortRequest(value: string) {
  return value.replace(/\s+/g, ' ').trim().slice(0, 160) || 'current request';
}

export function createSessionGoal(request: string, now = Date.now()): SessionGoal {
  const intent = classifyRequestIntent(request);
  const successCriteria = intent === 'plan'
    ? ['Create or update the requested plan artifact/answer', 'Do not implement source changes unless asked']
    : intent === 'test'
      ? ['Run the requested validation or closest relevant check', 'Report pass/fail accurately']
      : intent === 'review'
        ? ['Inspect the relevant current project state', 'Return evidence-based findings with file paths']
        : intent === 'answer'
          ? ['Answer the user using current project context when needed']
          : ['Inspect the relevant files', 'Make the requested change when needed', 'Validate the change when practical', 'Summarize only current-task changes and validation'];
  const state = createWorkState(request, intent, successCriteria, now);
  state.requiresTaskLedger = requiresTaskLedger(request, intent);
  return state;
}

export function observeGoalToolEvent(goal: SessionGoal, event: GoalToolEvent, now = Date.now()) {
  return observeWorkToolEvent(goal, event, now);
}

export function formatGoalStatus(goal: SessionGoal) {
  const action = goal.phase === 'starting' ? 'starting'
    : goal.phase === 'inspecting' ? 'inspecting'
      : goal.phase === 'editing' ? `${goal.touchedFiles.length} file${goal.touchedFiles.length === 1 ? '' : 's'} changed`
        : goal.phase === 'validating' ? `validation ${goal.validationCommands.at(-1)?.status ?? 'running'}`
          : goal.phase === 'summarizing' ? 'summarizing'
            : 'done';
  return `Goal: ${shortRequest(goal.originalUserRequest)} · ${action}`;
}

/** One-request direction for the active goal. The user request remains the source of truth. */
export function goalDirectionPrompt(intent: RequestIntent, compact: boolean) {
  const scope = 'Follow the user’s requested scope in any language. A request to plan, review, or explain implementation authorizes that deliverable, not implementation itself. A task list is not permission to expand the request. If implementation was not requested, do not implement it.';
  if (intent === 'plan' || intent === 'review' || intent === 'answer') return scope;
  return [
    scope,
    'For this goal, turn the user\'s explicit requirements into observable outcomes. For substantial work, use writeTasks as the outcome ledger and keep it current.',
    'When implementation is requested, implement one runnable slice, check it, then extend it. Run a relevant check before generating a large batch of dependent files. Keep failed checks open until the same check passes after the fix.',
    'For UI work, exercise a real interaction when a browser runner is available; otherwise name that coverage gap. Do not describe shadcn-style components as an installed shadcn system unless the project actually has one.',
    compact ? 'Compact profile: handle a few files per slice, make one dependent tool decision at a time, prefer concise tool output and targeted reads, and keep the next action explicit.' : '',
  ].filter(Boolean).join(' ');
}

/** A single mid-implementation nudge; the caller prevents repeats. */
export function earlyValidationPrompt() {
  return 'Several files changed without a check. Run the smallest relevant build, test, typecheck, or direct artifact check now; use its result to guide the next slice.';
}

// ── Completion/continuation control prompts ─────────────────────────────────
// Keep these small and reusable; prefer one shared helper over embedding
// near-identical model-facing control text in multiple loops. They are
// one-request nudges, never durable conversation history.

export function toolLoopBudgetPrompt() {
  return 'Tool slice reached for this model step — tools are no longer callable in this turn. Stop attempting to describe or announce tool calls (e.g. "Let me install", "Now I\'ll run", "Let me X"); those phrases imply tool use you cannot perform. Answer once with a bounded progress checkpoint: what is done so far (changes + validation evidence) and, if work remains, the single next concrete unfinished action. haze continues the active goal automatically from that line — do not manufacture a completion summary and do not treat this as the end of the task. Do not repeat yourself, do not loop, do not emit XML/JSON tool-call syntax.';
}

/** One-time hint when a turn navigates only with listFiles/grep while graph tools are available. */
export function graphNavigationPrompt() {
  return 'You have searched the code with listFiles/grep several times in this turn without using the code graph. For the next navigation step prefer the graph tools: graphOutline to see what a directory contains, graphSearch to locate a symbol by name, graphQuery for architecture and relationships, graphAffected before a risky edit. They answer in one call what otherwise takes several searches and reads; keep grep for exact strings and non-code files.';
}

export function repeatedToolCallPrompt(toolNames: string[]) {
  const names = [...new Set(toolNames)].join(', ');
  return `You already called ${names || 'a tool'} with identical input in this turn. Do not call the same tool again with the same arguments. Use the existing tool result already in the conversation, choose a different concrete tool/input if genuinely needed, or give the final/blocked status now.`;
}

/**
 * Ephemeral control appended to continue a response truncated by an
 * output-length finish. Asks the model to resume from where it stopped and
 * complete the requested artifact/answer. One-request nudge only.
 */
export function lengthContinuationPrompt() {
  return 'Your previous response was truncated by the output-token limit before it finished. Continue exactly from where you stopped and complete the requested artifact or answer. Do not repeat what you already produced; finish the in-progress work and then stop.';
}

/**
 * Ephemeral control for the single completion-rescue slice. Only mutation and
 * validation tools are available; discovery must not be reopened. The model gets
 * one tool-bearing step (at most two tool calls) to apply a concrete remaining
 * deliverable you already discovered, then one final tool-free synthesis.
 */
export function completionRescuePrompt() {
  return 'You reached the tool-boundary without a substantive final answer. Only edit/write and validation tools are available now. Use at most two tool calls to apply the single most important remaining concrete deliverable you already discovered (do not explore or read new files), then give the final status: current-task changes plus validation evidence, or a single short line stating the next unfinished action. Do not loop.';
}

export function malformedToolCallPrompt(toolName: string, chunkBytes: number, problem?: string) {
  const chunkGuidance = toolName === 'writeFile'
    ? ` Keep content below ${chunkBytes} UTF-8 bytes per call: write the first chunk normally, then continue the same file with append=true.`
    : '';
  const diagnosis = problem ? ` Specific problem: ${problem}.` : '';
  return `The ${toolName} call had invalid, malformed, or truncated JSON input and did not execute.${diagnosis} Retry it now with valid smaller arguments${problem ? ' that include every required parameter with the declared type' : ''}; do not merely announce that you will retry.${chunkGuidance}`;
}

/**
 * Ephemeral control for read-only edit recovery: a failed file mutation
 * requested a fresh read before any further mutation. Names the exact path
 * so the model re-reads it instead of retrying the stale edit. The tool set
 * stays intact; the execution-time gate in toolContext is the enforcer.
 */
export function editRecoveryReadPrompt(path: string) {
  return `A file mutation on ${path} failed and its content may be stale. Read ${path} with readFile now to get fresh content and current line numbers; the edit tools will reject any retry on ${path} until that read completes. Then retry the mutation once with corrected, fresh content. Do not retry the failed edit first and do not announce tool calls.`;
}

/**
 * Ephemeral control for a goal-continuation slice or a fresh continuation
 * turn. The model's stop was rejected (or its physical turn hit a budget
 * boundary) while structured evidence — declared task counts, post-edit
 * validation, or red→green pairs — shows unfinished work; this nudge requires
 * resuming concrete work rather than summarizing
 * again. One-request nudge only.
 */
export function goalContinuationPrompt(reason: string, taskCounts?: {total: number; pending: number; inProgress: number; completed: number}, detail?: string) {
  const taskLine = taskCounts
    ? ` The task list currently shows ${taskCounts.pending + taskCounts.inProgress} open item${taskCounts.pending + taskCounts.inProgress === 1 ? '' : 's'} of ${taskCounts.total}; update writeTasks as you complete them.`
    : '';
  const unresolved = reason.includes('failed and remains unresolved');
  const validationLine = reason.includes('validation') && !unresolved
    ? ' No recognized post-edit validation was recorded. Run one standard test/build command, directly execute the changed artifact as one unchained command, or call shell with purpose=validation for a custom assertion check.'
    : '';
  // Observed 2026-11: a bare "validation failed" notice let models re-answer
  // with prose (or rerun other kinds) while the actual red check stayed open.
  const unresolvedLine = unresolved
    ? ` Checks did run and one still fails: rerun the failed check${detail ? 's named below' : ' from this goal\'s earlier run (its command is in the conversation above)'} until it exits green; a passing check of another kind does not close it.`
    : '';
  const ledgerLine = reason.includes('outcome list')
    ? ' First call writeTasks with the concrete user-visible outcomes and their checks; keep the list until each outcome is complete.'
    : '';
  const redLine = reason.includes('failing check')
    ? ' Rerun the same validation command that failed before the edit and resolve it; a different check does not close the captured red evidence.'
    : '';
  const detailLine = detail ? ` ${detail}` : '';
  return `Continue the active goal: haze rejected stopping because structured evidence shows this turn is not complete (${reason}).${validationLine}${unresolvedLine}${ledgerLine}${redLine}${detailLine} The user's original request defines the scope in any language. A task list cannot authorize work beyond that request; revise out-of-scope tasks rather than carrying them out. Resume the next authorized unfinished task.${taskLine} Update writeTasks at each meaningful phase change and at completion. After any further edits, run the smallest relevant validation and report its real outcome. Report a blocker only when it is a concrete external tool, permission, dependency, or environment failure; unfinished work is not a blocker.`;
}
