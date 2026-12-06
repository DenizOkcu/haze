import {describe, expect, it} from 'vitest';
import {toolCallTally} from '../../src/core/agent/turnPolicy.js';
import {hazeTools} from '../../src/llm/hazeTools.js';

const call = (toolName: string) => ({type: 'tool-call', toolName, toolCallId: `${toolName}-id`});

describe('toolUsage', () => {
  it('counts assistant tool calls per tool in first-call order', () => {
    const tally = toolCallTally([
      {role: 'user', content: [{type: 'text', text: 'find it'}]},
      {role: 'assistant', content: [{type: 'text', text: 'looking'}, call('graphSearch'), call('grep')]},
      {role: 'tool', content: [{type: 'tool-result', toolName: 'grep', toolCallId: 'grep-id', output: {}}]},
      {role: 'assistant', content: [call('grep'), call('readFile')]},
    ]);
    expect(tally).toEqual({ok: true, total: 4, byTool: {graphSearch: 1, grep: 2, readFile: 1}, order: ['graphSearch', 'grep', 'readFile']});
  });

  it('reports an empty tally and tolerates unusual message shapes', () => {
    expect(toolCallTally([]).total).toBe(0);
    expect(toolCallTally([{role: 'assistant', content: 'plain text'}, {role: 'assistant', content: [{type: 'tool-call'}]}]).byTool).toEqual({});
  });

  it('is a read-only built-in that counts the conversation it is given', async () => {
    const execute = hazeTools.toolUsage!.execute!;
    const context = {toolCallId: 'usage-1', messages: [{role: 'assistant', content: [call('grep')]}]} as never;
    const result = await execute({}, context) as Record<string, unknown>;
    expect(result).toMatchObject({ok: true, total: 1, byTool: {grep: 1}, order: ['grep']});
    expect(String(result.note)).toContain('compaction');
  });
});
