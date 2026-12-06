import {describe, expect, it} from 'vitest';
import {classifyRequestIntent, createSessionGoal, formatGoalStatus, goalContinuationPrompt, goalDirectionPrompt, isPlanOnlyRequest, isReadOnlyRequest, malformedToolCallPrompt, observeGoalToolEvent, repeatedToolCallPrompt, requiresTaskLedger, toolLoopBudgetPrompt} from '../../../src/core/agent/goalPolicy.js';

describe('requestClassifier', () => {
  it('classifies plan-only requests without treating them as actions', () => {
    expect(isPlanOnlyRequest('create a plan for auth')).toBe(true);
    expect(classifyRequestIntent('create a plan for auth')).toBe('plan');
  });

  it('classifies implementation, fix, and validation requests', () => {
    expect(classifyRequestIntent('add password reset emails')).toBe('implement');
    expect(classifyRequestIntent('fix login tests')).toBe('fix');
    expect(classifyRequestIntent('run npm test')).toBe('test');
    expect(classifyRequestIntent('create a Koa API and make the models run locally')).toBe('implement');
    expect(classifyRequestIntent('build a React frontend')).toBe('implement');
    expect(classifyRequestIntent('commit')).toBe('implement');
    expect(classifyRequestIntent('review the logs and implement the feature')).toBe('implement');
    expect(classifyRequestIntent('review how to build the app')).toBe('review');
    expect(classifyRequestIntent('review the logs, fix the failures')).toBe('fix');
  });

  it('requires an outcome list for broad work while keeping small edits quick', () => {
    expect(requiresTaskLedger('build a frontend\n- meal search\n- recommendations', 'implement')).toBe(true);
    expect(requiresTaskLedger('add a button', 'implement')).toBe(false);
    // A single detailed item, however long, is not breadth.
    expect(requiresTaskLedger(`implement the login form with email and password validation, rate limiting, and full accessibility support across the entire app`, 'implement')).toBe(false);
    expect(requiresTaskLedger('review this file\n- security\n- readability', 'review')).toBe(false);
    expect(createSessionGoal('build a frontend\n- meal search\n- recommendations').requiresTaskLedger).toBe(true);
  });

  it('never requires an outcome list for a request that forbids edits', () => {
    // Observed 2026-12-06: an incidental "I want to add" inside a read-only
    // codebase Q&A classified the turn `implement` and forced writeTasks.
    const request = 'Do not edit any files and do not run tests or builds. Answer three questions.\n1. I want to add a warning. Find where it goes.\n2. Find the classifier.';
    expect(classifyRequestIntent(request)).toBe('implement');
    expect(createSessionGoal(request).requiresTaskLedger).toBe(false);
    expect(isReadOnlyRequest('read-only review of the parser')).toBe(true);
    expect(requiresTaskLedger('build a frontend\n- meal search\n- recommendations', 'implement')).toBe(true);
  });
});

describe('SessionGoal', () => {
  it('tracks touched files and validation commands from tool events', () => {
    const goal = createSessionGoal('add a feature', 1);
    observeGoalToolEvent(goal, {toolName: 'readFile', input: {path: 'src/a.ts'}, success: true}, 2);
    expect(goal.phase).toBe('inspecting');

    observeGoalToolEvent(goal, {toolName: 'editFile', input: {path: 'src/a.ts'}, success: true}, 3);
    expect(goal.phase).toBe('editing');
    expect(goal.touchedFiles).toEqual(['src/a.ts']);

    observeGoalToolEvent(goal, {toolName: 'shell', input: {command: 'npm test'}, success: true, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'tests passed', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}}, 4);
    expect(goal.phase).toBe('validating');
    expect(goal.validationCommands).toEqual([{command: 'npm test', status: 'passed'}]);
    expect(formatGoalStatus(goal)).toContain('Goal: add a feature');
  });

  it('does not count duplicate skipped tool outputs as progress', () => {
    const goal = createSessionGoal('add a feature', 1);
    observeGoalToolEvent(goal, {toolName: 'editFile', input: {path: 'src/a.ts'}, success: true, duplicateSkipped: true}, 2);
    expect(goal.phase).toBe('starting');
    expect(goal.touchedFiles).toEqual([]);
  });
});

describe('completionPrompts', () => {
  it('keeps user scope authoritative even when the classifier or task list is wrong', () => {
    expect(goalDirectionPrompt('implement', false)).toContain('A task list is not permission to expand the request');
    expect(goalDirectionPrompt('plan', false)).toContain('not implementation itself');
    expect(goalContinuationPrompt('pending tasks')).toContain('A task list cannot authorize work beyond that request');
  });
  it('directs implementation toward outcomes, vertical slices, and honest UI coverage', () => {
    const prompt = goalDirectionPrompt('implement', true);
    expect(prompt).toContain('writeTasks');
    expect(prompt).toContain('one runnable slice');
    expect(prompt).toContain('real interaction');
    expect(prompt).toContain('Compact profile');
  });
  it('uses autonomous-friendly tool slice wording', () => {
    const prompt = toolLoopBudgetPrompt();
    expect(prompt).toMatch(/haze continues the active goal automatically/i);
    expect(prompt).toMatch(/progress checkpoint/i);
    expect(prompt).not.toContain('You cannot call tools now');
  });

  it('forbids announcement-style tool-call loops', () => {
    const prompt = toolLoopBudgetPrompt();
    expect(prompt).toMatch(/do not repeat yourself/i);
    expect(prompt).toMatch(/Let me|Now I/i);
  });

  it('steers repeated tool calls back to the model', () => {
    const prompt = repeatedToolCallPrompt(['readFile', 'readFile']);
    expect(prompt).toMatch(/already called readFile/i);
    expect(prompt).toMatch(/Do not call the same tool again/i);
    expect(prompt).toMatch(/existing tool result/i);
  });

  it('requires malformed writes to retry in bounded chunks', () => {
    const prompt = malformedToolCallPrompt('writeFile', 16_384);
    expect(prompt).toMatch(/retry it now/i);
    expect(prompt).toMatch(/append=true/i);
    expect(prompt).toContain('16384');
  });

  it('names the specific input defect in the malformed-retry instruction (session d5fe72)', () => {
    const prompt = malformedToolCallPrompt('readFile', 16_384, 'the input omitted the required parameter `path`');
    expect(prompt).toContain('Specific problem: the input omitted the required parameter `path`');
    expect(prompt).toMatch(/include every required parameter with the declared type/i);
    // Without a diagnosis the generic instruction is preserved unchanged.
    expect(malformedToolCallPrompt('readFile', 16_384)).not.toContain('Specific problem');
  });
});
