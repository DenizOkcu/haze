import {tool, type Tool} from 'ai';
import {z} from 'zod';
import {toolCallTally} from '../../core/agent/turnPolicy.js';

/**
 * Counts of the main agent's own tool calls, derived from the conversation
 * instead of the model's memory (both compared runs of 2026-12-06 misreported
 * their grep/readFile counts). Covers the tool calls currently in context:
 * calls removed by compaction are no longer countable and the note says so.
 */
export const toolUsageTool: Tool = tool({
  description: 'Count the tools you have called so far in this conversation, per tool and in first-call order. Use whenever the user asks which tools you used or how many times; never estimate these counts from memory.',
  inputSchema: z.object({}),
  execute: async (_input, context) => ({
    ...toolCallTally(context.messages ?? []),
    note: 'Main-agent tool calls still present in the conversation context; calls removed by compaction are not included.',
  }),
});
