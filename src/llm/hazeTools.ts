import type {ToolSet} from 'ai';
import {writeTasksTool} from './tools/taskTool.js';
import {readToolOutputTool} from './tools/storedOutputTool.js';
import {fileTools} from './tools/fileTools.js';
import {fetchTool} from './tools/fetchTool.js';
import {shellTool} from './tools/shellTool.js';
import {processTool} from './tools/processTool.js';
import {graphTools} from './tools/graphTools.js';
import {gitTools} from './tools/gitTools.js';
import {toolUsageTool} from './tools/toolUsageTool.js';

/**
 * The public built-in tool catalog. Implementations live in `tools/`
 * (`fileTools.ts` holds the workspace file tools); this file only composes.
 */
export const hazeTools: ToolSet = {
  ...fileTools,
  writeTasks: writeTasksTool,
  readToolOutput: readToolOutputTool,
  toolUsage: toolUsageTool,
  fetch: fetchTool,
  shell: shellTool,
  process: processTool,
  ...graphTools,
  ...gitTools,
};
