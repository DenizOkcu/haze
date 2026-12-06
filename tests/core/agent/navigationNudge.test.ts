import {describe, expect, it} from 'vitest';
import {navigationToolCounts} from '../../../src/core/agent/turnPolicy.js';
import {graphNavigationPrompt, repeatedToolCallPrompt} from '../../../src/core/agent/goalPolicy.js';

describe('graph navigation nudge', () => {
  it('counts listFiles/grep calls and graph calls across the completed steps', () => {
    const steps = [
      {toolCalls: [{toolName: 'listFiles', input: {path: 'src'}}]},
      {toolCalls: [{toolName: 'grep', input: {pattern: 'a'}}, {toolName: 'readFile', input: {path: 'x'}}]},
      {toolCalls: [{toolName: 'grep', input: {pattern: 'b'}}]},
    ];
    expect(navigationToolCounts(steps)).toEqual({textSearchCalls: 3, graphCalls: 0});
    expect(navigationToolCounts([...steps, {toolCalls: [{toolName: 'graphSearch', input: {query: 'x'}}]}])).toEqual({textSearchCalls: 3, graphCalls: 1});
    expect(navigationToolCounts([])).toEqual({textSearchCalls: 0, graphCalls: 0});
  });

  it('names the graph tools and stays a one-step instruction', () => {
    const prompt = graphNavigationPrompt();
    for (const tool of ['graphOutline', 'graphSearch', 'graphQuery', 'graphAffected']) expect(prompt).toContain(tool);
    expect(prompt).not.toContain('\n');
  });

  it('is distinct from the repeated-tool redirect', () => {
    expect(repeatedToolCallPrompt(['grep'])).toContain('identical input');
    expect(graphNavigationPrompt()).not.toContain('identical input');
  });
});
