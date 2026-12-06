import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {RESCUE_BOUNDARY} from '../../../src/core/agent/completionController.js';
import {restrictToRescueTools} from '../../../src/cli/commands/streaming/attemptSetup.js';
import {createToolGroupLoader, type ToolGroup} from '../../../src/llm/toolGroups.js';
import {tool} from 'ai';
import {z} from 'zod';

interface FakeFullStreamPart {
  type: string;
  [key: string]: unknown;
}

interface FakeAgent {
  streamArgs: Array<{messages: unknown[]; abortSignal: AbortSignal}>;
  stream: AsyncIterable<FakeFullStreamPart>;
  response: Promise<{messages: unknown[]}>;
  responseMessages: Promise<unknown[]>;
  options: Record<string, unknown>;
  prepareStep: ((args: unknown) => unknown) | undefined;
  onStepEnd: ((args: unknown) => void) | undefined;
  onEnd: ((event: {usage?: unknown; responseMessages: unknown[]; response: {messages: unknown[]}}) => void) | undefined;
}

interface FakeModelHandle {
  model: unknown;
  config: {providerName: string; baseURL: string; modelName: string; cacheKey: string; capabilities: Record<string, boolean>; contextWindowSource?: 'settings' | 'catalog' | 'user-fallback' | 'default-fallback'; contextWindowTokens?: number; maxOutputTokens?: number};
}

interface MocksConfig {
  modelHandle: FakeModelHandle | undefined;
  executeAtEpoch?: Record<number, {name: string; input: unknown}>;
  contextOverflow?: boolean;
  retryable?: boolean;
  streamParts?: FakeFullStreamPart[];
  responseMessages?: unknown[];
  /** Per-call response messages, indexed by bounded SDK epoch (1-based). */
  callResponseMessages?: unknown[][];
  availableTools?: Record<string, unknown>;
  failFirstNAgents?: number;
  idle?: boolean;
  hangUntilAbort?: boolean;
  stepEnds?: Array<{stepNumber: number; text: string; toolCalls: unknown[]; toolResults?: unknown[]; finishReason?: string; response?: {messages: unknown[]}}>;
  /** Per-call stream parts, indexed by agent call number (1-based). Enables recovery-slice scenarios. */
  callStreams?: FakeFullStreamPart[][];
  /** Per-call step ends, indexed by agent call number (1-based). */
  callStepEnds?: Array<Array<{stepNumber: number; text: string; toolCalls: unknown[]; toolResults?: unknown[]; finishReason?: string; response?: {messages: unknown[]}}>>;
  /** 1-based agent call numbers whose stream yields its parts, then hangs with no further events until aborted (model-stream idle stall). */
  stallCalls?: number[];
  /** Reproduce providers that end the aborted iterator but reject responseMessages with a generic error. */
  stalledResponseError?: string;
  /** 1-based agent call numbers whose stream rejects with a context-overflow error. */
  overflowCalls?: number[];
  /** 1-based agent call numbers whose stream rejects with a transient retryable error. */
  retryableCalls?: number[];
  /** Stream never settles, even after abort (abort-ignoring model stream). */
  ignoreAbort?: boolean;
  /** With `ignoreAbort`: yield these parts once aborted, then hang forever (late zombie output). */
  latePartsAfterAbort?: FakeFullStreamPart[];
}

const mocks = vi.hoisted(() => {
  return {
    assembledCalls: [] as unknown[],
    streamedMessages: [] as unknown[][],
    agentOptions: [] as Array<Record<string, unknown>>,
    agentToolNames: [] as string[][],
    executedToolResults: [] as unknown[],
    closeMcpCalls: [] as unknown[],
    generateTextCalls: [] as unknown[],
    generateTextFails: false,
    deadlineCalls: [] as number[],
    assembleContextResult: null as null | {
      systemPrompt: string;
      availableTools: Record<string, unknown>;
      deferredTools?: Record<string, unknown>;
      executionScope?: unknown;
      toolCategories: Map<string, string>;
      loadedMcp?: {clients: Array<{close: () => Promise<void>} | {close: () => Promise<void>}>; tools: Record<string, unknown>; errors: string[]};
    },
  };
});

function makeAgent(parts: FakeFullStreamPart[], responseMessages: unknown[]): FakeAgent {
  const agent: FakeAgent = {
    streamArgs: [],
    stream: (async function* () {
      for (const part of parts) yield part;
    })(),
    response: Promise.resolve({messages: responseMessages}),
    responseMessages: Promise.resolve(responseMessages),
    options: {},
    prepareStep: undefined,
    onStepEnd: undefined,
    onEnd: undefined,
  };
  return agent;
}

async function loadStreaming(config: MocksConfig) {
  const parts = config.streamParts ?? [];
  const responseMessages = config.responseMessages ?? [];
  let agentCallCount = 0;

  vi.doMock('../../../src/llm/client.js', async (importOriginal) => ({
    // Spread the actual module so non-mocked exports (e.g. isLocalProviderUrl,
    // used by attemptSetup for the local idle-window default) stay real.
    ...(await importOriginal<typeof import('../../../src/llm/client.js')>()),
    modelWithConfig: async () => config.modelHandle ?? undefined,
    providerRequestSettings: () => ({}),
  }));

  vi.doMock('../../../src/llm/requestContext.js', () => ({
    assembleRequestContext: async (input: {executionScope?: unknown}) => {
      const executionScope = input.executionScope ?? {coordinator: {scope: 'shared'}, mutationPolicy: {scope: 'shared'}};
      mocks.assembledCalls.push({input, executionScope});
      return mocks.assembleContextResult ?? {
        systemPrompt: 'You are haze.',
        availableTools: config.availableTools ?? {shell: {description: 'shell', execute: async () => ({ok: true})}},
        toolCategories: new Map(Object.keys(config.availableTools ?? {shell: {}}).map(name => [name, 'builtin'])),
        executionScope,
      };
    },
  }));

  vi.doMock('../../../src/llm/mcp.js', () => ({
    closeMcpClients: async (clients: unknown) => {
      mocks.closeMcpCalls.push(clients);
    },
  }));

  // The turn reads settings once at start (CR-024); keep tests home-isolated.
  vi.doMock('../../../src/config/settings.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/config/settings.js')>();
    return {...actual, readSettings: async () => ({})};
  });

  vi.doMock('ai', async () => {
    const actual = await vi.importActual<typeof import('ai')>('ai');
    class FakeToolLoopAgent {
      options: Record<string, unknown>;
      prepareStep: ((args: unknown) => unknown) | undefined;
      onStepEnd: ((args: unknown) => void) | undefined;
      onEnd: ((event: unknown) => void) | undefined;
      _fake: FakeAgent;
      constructor(options: Record<string, unknown>) {
        this.options = options;
        mocks.agentOptions.push(options);
        mocks.agentToolNames.push(Object.keys(options.tools as object));
        this.prepareStep = options.prepareStep as never;
        this.onStepEnd = options.onStepEnd as never;
        this.onEnd = options.onEnd as never;
        this._fake = makeAgent(parts, responseMessages);
      }
      async stream({messages, abortSignal}: {messages: unknown[]; abortSignal: AbortSignal}) {
        agentCallCount += 1;
        const isFirstCall = agentCallCount === 1;
        const scheduled = config.executeAtEpoch?.[agentCallCount];
        if (scheduled) {
          const currentTool = (this.options.tools as Record<string, {execute: (input: unknown, context: unknown) => Promise<unknown>}>)[scheduled.name];
          if (!currentTool) throw new Error(`Tool ${scheduled.name} was not exposed in epoch ${agentCallCount}`);
          mocks.executedToolResults.push(await currentTool.execute(scheduled.input, {abortSignal}));
        }
        const prepared = await this.prepareStep?.({steps: [], messages});
        const preparedMessages = typeof prepared === 'object' && prepared != null && 'messages' in prepared && Array.isArray(prepared.messages)
          ? prepared.messages
          : messages;
        this._fake.streamArgs.push({messages: preparedMessages, abortSignal});
        mocks.streamedMessages.push(preparedMessages);
        this._fake.options = this.options;
        this._fake.prepareStep = this.prepareStep;
        this._fake.onStepEnd = this.onStepEnd;
        this._fake.onEnd = this.onEnd;
        if (config.hangUntilAbort) {
          let onAbort: (() => void) | undefined;
          const aborted = new Error('aborted');
          const waitForAbort = new Promise<void>((resolve) => {
            onAbort = () => resolve();
            if (abortSignal.aborted) resolve();
            else abortSignal.addEventListener('abort', onAbort);
          });
          const cleanup = () => {
            if (onAbort && !abortSignal.aborted) abortSignal.removeEventListener('abort', onAbort);
          };
          void waitForAbort.then(cleanup, cleanup);
          const streamAbort = async function* () {
            await waitForAbort;
            cleanup();
            throw aborted;
          };
          return {
            stream: streamAbort(),
            response: waitForAbort.then(() => {
              cleanup();
              return {messages: []};
            }),
            responseMessages: waitForAbort.then(() => []),
          };
        }
        if (config.ignoreAbort) {
          const waitForAbort = new Promise<void>(resolve => {
            if (abortSignal.aborted) resolve();
            else abortSignal.addEventListener('abort', () => resolve(), {once: true});
          });
          const never = new Promise<void>(() => undefined);
          return {
            stream: (async function* () {
              if (config.latePartsAfterAbort) {
                await waitForAbort;
                for (const part of config.latePartsAfterAbort) yield part;
              }
              await never;
            })(),
            response: never.then(() => ({messages: []})),
            responseMessages: never.then(() => []),
          };
        }
        if ((isFirstCall && config.contextOverflow) || config.overflowCalls?.includes(agentCallCount)) {
          const error = new Error('Request exceeds maximum context length');
          (error as Error & {cause?: unknown}).cause = 'context';
          return {
            stream: (async function* () {
              yield {type: 'error', error};
            })(),
            response: Promise.resolve({messages: []}),
            responseMessages: Promise.reject(error),
          };
        }
        if ((isFirstCall && config.retryable) || config.retryableCalls?.includes(agentCallCount)) {
          const error = new Error('Service overloaded (503)');
          return {
            stream: (async function* () {
              yield {type: 'error', error};
            })(),
            response: Promise.resolve({messages: []}),
            responseMessages: Promise.reject(error),
          };
        }
        const onStepEnd = this.onStepEnd;
        const callIndex = agentCallCount - 1;
        const activeParts = config.callStreams ? config.callStreams[Math.min(callIndex, config.callStreams.length - 1)] : parts;
        const stepEnds = config.callStepEnds ? config.callStepEnds[Math.min(callIndex, config.callStepEnds.length - 1)] : (config.stepEnds ?? []);
        const activeResponseMessages = config.callResponseMessages
          ? config.callResponseMessages[Math.min(callIndex, config.callResponseMessages.length - 1)]
          : responseMessages;
        if (config.stallCalls?.includes(agentCallCount)) {
          let onAbort: (() => void) | undefined;
          const waitForAbort = new Promise<void>(resolve => {
            onAbort = () => resolve();
            if (abortSignal.aborted) resolve();
            else abortSignal.addEventListener('abort', onAbort);
          });
          const cleanup = () => {
            if (onAbort && !abortSignal.aborted) abortSignal.removeEventListener('abort', onAbort);
          };
          void waitForAbort.then(cleanup, cleanup);
          return {
            stream: (async function* () {
              for (const step of stepEnds) onStepEnd?.({...step, toolResults: step.toolResults ?? [], finishReason: step.finishReason ?? 'tool-calls', usage: {}, response: {messages: step.response?.messages ?? []}});
              for (const part of activeParts) {
                if (typeof part.testNow === 'number') vi.setSystemTime(part.testNow);
                yield part;
              }
              // Model stream hangs: no further parts until the idle timer aborts.
              await waitForAbort;
              if (!config.stalledResponseError) throw new Error('aborted');
            })(),
            response: waitForAbort.then(() => {
              cleanup();
              return {messages: []};
            }),
            responseMessages: waitForAbort.then(() => {
              cleanup();
              if (config.stalledResponseError) throw new Error(config.stalledResponseError);
              return [];
            }),
          };
        }
        return {
          ...this._fake,
          stream: (async function* () {
            for (const step of stepEnds) onStepEnd?.({...step, toolResults: step.toolResults ?? [], finishReason: step.finishReason ?? 'tool-calls', usage: {}, response: {messages: step.response?.messages ?? []}});
            for (const part of activeParts) {
              if (typeof part.testNow === 'number') vi.setSystemTime(part.testNow);
              yield part;
            }
          })(),
          response: Promise.resolve({messages: activeResponseMessages}),
          responseMessages: Promise.resolve(activeResponseMessages),
        };
      }
    }
    return {
      ...actual,
      ToolLoopAgent: FakeToolLoopAgent,
      streamText: (args: unknown) => {
        mocks.generateTextCalls.push(args);
        if (mocks.generateTextFails) throw new Error('summarizer unavailable');
        return {text: Promise.resolve('MODEL SUMMARY: goal preserved, next action recorded.'), usage: Promise.resolve({})};
      },
      isStepCount: (n: number) => ({steps: n}),
    };
  });

  vi.doMock('../../../src/core/deadline.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/core/deadline.js')>();
    return {
      ...actual,
      createAbsoluteDeadline: (input: {timeoutMs: number}) => {
        mocks.deadlineCalls.push(input.timeoutMs);
        return actual.createAbsoluteDeadline(input);
      },
    };
  });

  vi.resetModules();
  const streamingModule = await import('../../../src/cli/commands/streaming.js');
  // The goal supervisor imports runAgentTurn from streaming.js; load it from
  // the same mocked registry so E2E tests exercise the real turn stack.
  const supervisorModule = await import('../../../src/cli/commands/streaming/goalSupervisor.js');
  return {...streamingModule, runAgentGoal: supervisorModule.runAgentGoal};
}

function makeCallbacks() {
  const messages: Array<{role: string; text: string; id?: string}> = [];
  const events: Array<{type: string}> = [];
  const debug: string[] = [];
  const conversationSets: unknown[][] = [];
  const controllers: AbortController[] = [];
  let busy = false;
  let lastAssistantText = '';
  return {
    addMessage: (msg: {id?: string; role: string; text: string}) => {
      messages.push(msg);
    },
    updateMessage: () => undefined,
    setConversation: (msgs: unknown[]) => {
      conversationSets.push(msgs);
    },
    setBusy: (b: boolean) => {
      busy = b;
    },
    debugLog: (line: string) => {
      debug.push(line);
    },
    getConversation: () => conversationSets.at(-1) ?? [],
    getLastAssistantText: () => lastAssistantText,
    setLastAssistantText: (text: string) => {
      lastAssistantText = text;
    },
    onEvent: (event: {type: string}) => {
      events.push(event);
    },
    recordTokenUsage: () => undefined,
    setGoalStatus: () => undefined,
    setWorkState: () => undefined,
    onTasksChanged: () => undefined,
    setAbortController: (controller: AbortController | null) => {
      if (controller) controllers.push(controller);
    },
    compactConversation: () => false,
    messages,
    events,
    debug,
    conversationSets,
    controllers,
    isBusy: () => busy,
  };
}

beforeEach(() => {
  mocks.assembledCalls.length = 0;
  mocks.streamedMessages.length = 0;
  mocks.agentOptions.length = 0;
  mocks.agentToolNames.length = 0;
  mocks.executedToolResults.length = 0;
  mocks.closeMcpCalls.length = 0;
  mocks.generateTextCalls.length = 0;
  mocks.generateTextFails = false;
  mocks.deadlineCalls.length = 0;
  mocks.assembleContextResult = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runAgentTurn: setup', () => {
  it('emits a turn_start event and adds the user message', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [{type: 'text-delta', text: 'The requested answer is complete.'}, {type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('hello', undefined, [], cb);
    expect(cb.events[0]?.type).toBe('turn_start');
    expect(cb.messages[0]).toEqual({role: 'user', text: 'hello'});
    expect(cb.events.at(-1)?.type).toBe('turn_end');
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('steers malformed write input into a forced smaller retry', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {writeFile: {description: 'write'}},
      toolCategories: new Map([['writeFile', 'builtin']]),
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await runAgentTurn('write a large file', undefined, [], makeCallbacks());
    const options = mocks.agentOptions.at(-1)!;
    const repair = options.experimental_repairToolCall as (input: unknown) => Promise<unknown>;
    const error = new Error('JSON parsing failed');
    error.name = 'AI_InvalidToolInputError';
    await expect(repair({toolCall: {toolName: 'writeFile'}, error})).resolves.toBeNull();
    const prepare = options.prepareStep as (input: unknown) => {toolChoice: unknown; activeTools?: string[]; messages: unknown[]};
    const prepared = prepare({steps: [], messages: []});
    expect(prepared.toolChoice).toBe('required');
    expect(prepared.activeTools).toEqual(['writeFile']);
    expect(JSON.stringify(prepared.messages)).toMatch(/append=true/);
    await repair({toolCall: {toolName: 'writeFile'}, error});
    const second = prepare({steps: [], messages: []}) as {toolChoice: unknown; activeTools?: string[]};
    expect(second.toolChoice).toBe('required');
    expect(second.activeTools).toEqual(['writeFile']);
    await repair({toolCall: {toolName: 'writeFile'}, error});
    expect(prepare({steps: [], messages: []}).toolChoice).toBe('none');
  });

  it('names the omitted required parameter in the forced malformed retry (session d5fe72)', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {readFile: {description: 'read'}},
      toolCategories: new Map([['readFile', 'builtin']]),
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await runAgentTurn('read the app', undefined, [], makeCallbacks());
    const options = mocks.agentOptions.at(-1)!;
    const repair = options.experimental_repairToolCall as (input: unknown) => Promise<unknown>;
    const error = new Error('Invalid input for tool readFile');
    error.name = 'AI_InvalidToolInputError';
    // The observed defect: every optional parameter present, `path` missing.
    await expect(repair({
      toolCall: {toolCallId: 'c1', toolName: 'readFile', input: JSON.stringify({limit: 20, mode: 'exact', allowIgnored: false})},
      error,
      inputSchema: async () => ({type: 'object', properties: {path: {type: 'string'}, limit: {type: 'number'}, mode: {type: 'string'}, allowIgnored: {type: 'boolean'}}, required: ['path']}),
    })).resolves.toBeNull();
    const prepare = options.prepareStep as (input: unknown) => {messages: unknown[]};
    const prepared = prepare({steps: [], messages: []});
    expect(JSON.stringify(prepared.messages)).toContain('Specific problem: the input omitted the required parameter `path`');
    // The diagnosis is consumed with the retry; a later step keeps the generic guard only.
    await repair({toolCall: {toolName: 'readFile'}, error});
    const second = prepare({steps: [], messages: []}) as {messages: unknown[]};
    expect(JSON.stringify(second.messages)).not.toContain('Specific problem');
  });

  it('repairs out-of-range numeric tool input by clamping to schema bounds', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {grep: {description: 'search'}},
      toolCategories: new Map([['grep', 'builtin']]),
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await runAgentTurn('search everywhere', undefined, [], makeCallbacks());
    const options = mocks.agentOptions.at(-1)!;
    const repair = options.experimental_repairToolCall as (input: unknown) => Promise<unknown>;
    const error = new Error('Invalid input for tool grep');
    error.name = 'AI_InvalidToolInputError';
    const repaired = await repair({
      toolCall: {toolCallId: 'c1', toolName: 'grep', input: JSON.stringify({pattern: '.', maxMatches: 9999})},
      error,
      inputSchema: async () => ({type: 'object', properties: {pattern: {type: 'string'}, maxMatches: {type: 'integer', maximum: 200}}}),
    });
    expect(repaired).toEqual({type: 'tool-call', toolCallId: 'c1', toolName: 'grep', input: JSON.stringify({pattern: '.', maxMatches: 200})});
    // A successful clamp repair must not enter the forced-retry constraint.
    const prepare = options.prepareStep as (input: unknown) => {toolChoice?: unknown} | undefined;
    expect(prepare({steps: [], messages: []})).toBeUndefined();
  });

  it('updates edit recovery before the next prepareStep instead of waiting for streamed tool results', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {readFile: {description: 'read'}, editFile: {description: 'edit'}},
      toolCategories: new Map([['readFile', 'builtin'], ['editFile', 'builtin']]),
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await runAgentTurn('fix a.ts', undefined, [], makeCallbacks());
    const options = mocks.agentOptions.at(-1)!;
    const onStepEnd = options.onStepEnd as (input: Record<string, unknown>) => void;
    const prepare = options.prepareStep as (input: {steps: unknown[]; messages: unknown[]}) => {activeTools?: string[]; messages?: unknown} | undefined;
    const base = {stepNumber: 0, text: '', toolCalls: [], toolResults: [], finishReason: 'tool-calls', usage: {}, response: {messages: []}};

    onStepEnd({...base, content: [{type: 'tool-result', toolName: 'editFile', input: {path: './a.ts'}, output: {ok: false, recoveryTool: 'readFile'}}]});
    const guided = prepare({steps: [], messages: []});
    expect(guided?.activeTools).toBeUndefined();
    expect(JSON.stringify(guided?.messages)).toContain('./a.ts');
    expect(JSON.stringify(guided?.messages)).toMatch(/readFile/);

    onStepEnd({...base, stepNumber: 1, content: [{type: 'tool-result', toolName: 'readFile', input: {path: 'a.ts'}, output: {ok: true, content: 'x'}}]});
    expect(prepare({steps: [], messages: []})?.activeTools).toBeUndefined();
  });

  it('redirects repeated identical tool calls with an instruction, never by narrowing tools (2026-10-30 session 30fd6f)', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {readFile: {description: 'read'}, shell: {description: 'shell'}},
      toolCategories: new Map([['readFile', 'builtin'], ['shell', 'builtin']]),
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await runAgentTurn('inspect a.ts', undefined, [], makeCallbacks());
    const options = mocks.agentOptions.at(-1)!;
    const prepare = options.prepareStep as (input: {steps: Array<{toolCalls: Array<{toolName: string; input: unknown}>; text: string}>; messages: unknown[]}) => {toolChoice?: unknown; activeTools?: string[]; messages?: unknown[]} | undefined;
    const repeatedStep = {toolCalls: [{toolName: 'readFile', input: {path: 'a.ts'}}], text: ''};
    const redirected = prepare({steps: [{...repeatedStep}, {...repeatedStep}], messages: []});
    expect(redirected?.activeTools).toBeUndefined();
    expect(redirected?.toolChoice).toBeUndefined();
    expect(JSON.stringify(redirected?.messages)).toMatch(/already called readFile with identical input/);
    // An identical validation rerun is not a repeat: no redirect at all.
    const validationStep = {toolCalls: [{toolName: 'shell', input: {command: 'cd /repo && npm run typecheck'}}], text: ''};
    expect(prepare({steps: [{...validationStep}, {...validationStep}], messages: []})).toBeUndefined();
  });

  it('nudges for validation when mutations accrue after an already-recorded validation (2026-10-30 session 30fd6f)', async () => {
    const validationStream = (id: string) => [
      {type: 'tool-call', toolCallId: id, toolName: 'shell', input: {command: 'npm test'}},
      {type: 'tool-result', toolCallId: id, toolName: 'shell', input: {command: 'npm test'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
      {type: 'finish', finishReason: 'tool-calls'},
    ] as FakeFullStreamPart[];
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      availableTools: {editFile: {description: 'edit', execute: async () => ({ok: true})}, shell: {description: 'shell', execute: async () => ({ok: true})}},
      // One synthetic step end per agent call so the epoch loop advances
      // (the mock never derives step completion from streamed parts alone).
      stepEnds: [{stepNumber: 0, text: '', toolCalls: [], response: {messages: []}}],
      callStreams: [
        validationStream('v0'),
        ...Array.from({length: 8}, (_, index) => [
          {type: 'tool-call', toolCallId: `e${index}`, toolName: 'editFile', input: {path: `src/f${index}.ts`}},
          {type: 'tool-result', toolCallId: `e${index}`, toolName: 'editFile', input: {path: `src/f${index}.ts`}, output: {ok: true}},
          {type: 'finish', finishReason: 'tool-calls'},
        ] as FakeFullStreamPart[]),
        validationStream('v1'),
        [{type: 'text-delta', text: 'Validated after the edits.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    await runAgentTurn('implement', undefined, [], cb);
    // The request after the 8th unvalidated mutation carries the
    // stale-validation nudge — the branch that once never fired because
    // validationSeq > 0 from the earlier green check.
    expect(mocks.streamedMessages.some(request => /Several files changed without a check/.test(JSON.stringify(request)))).toBe(true);
  });

  it('uses displayValue when provided instead of the raw value', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('raw', 'display', [], cb);
    expect(cb.messages[0]).toEqual({role: 'user', text: 'display'});
  });

  it('sends image attachments as multipart user content and keeps text-only turns as strings (F03, AC1)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Fixed.'}, {type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const attachment = {
      displayPath: 'shot.png', absolutePath: '/tmp/shot.png', fileName: 'shot.png',
      mediaType: 'image/png', bytes: 3, data: new Uint8Array([1, 2, 3]),
    };

    // With attachments: the user message is multipart (text + file part).
    const withImage = makeCallbacks();
    await runAgentTurn('fix this layout', undefined, [], withImage, 0, false, false, undefined, undefined, {attachments: [attachment]});
    const multipartCall = mocks.streamedMessages[0] as Array<{role: string; content: unknown}>;
    const multipartUser = multipartCall.filter(message => message.role === 'user').at(-1);
    expect(Array.isArray(multipartUser?.content)).toBe(true);
    const parts = multipartUser?.content as Array<Record<string, unknown>>;
    expect(parts[0]).toEqual({type: 'text', text: 'fix this layout'});
    expect(parts[1]).toMatchObject({type: 'file', mediaType: 'image/png', filename: 'shot.png'});
    expect((parts[1]?.data as Uint8Array).byteLength).toBe(3);

    // Without attachments: the user message stays a plain string. The first
    // turn may have issued ask-gated continuation slices first, so index from
    // the start of this turn's calls.
    const textOnly = makeCallbacks();
    const beforeTextOnly = mocks.streamedMessages.length;
    await runAgentTurn('plain prompt', undefined, [], textOnly);
    const textCall = mocks.streamedMessages[beforeTextOnly] as Array<{role: string; content: unknown}>;
    const textUser = textCall.filter(message => message.role === 'user').at(-1);
    expect(textUser?.content).toBe('plain prompt');
  });

  it('keeps older successful tool messages exact until real context compaction is required', async () => {
    const oldOutput = `old-cache-prefix-${'x'.repeat(2_000)}`;
    const history = Array.from({length: 4}, (_, index) => [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: `t${index}`, toolName: 'shell', input: {command: `printf ${index}`}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: `t${index}`, toolName: 'shell', input: {command: `printf ${index}`}, output: {type: 'json', value: {ok: true, stdout: index === 0 ? oldOutput : `output-${index}`}}}]},
    ]).flat();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}, contextWindowSource: 'settings', contextWindowTokens: 200_000}},
      streamParts: [{type: 'text-delta', text: 'History retained.'}, {type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'History retained.'}],
    });
    const cb = makeCallbacks();
    cb.setConversation(history);
    await runAgentTurn('continue', undefined, [], cb);

    expect(JSON.stringify(mocks.streamedMessages[0])).toContain(oldOutput);
    expect(JSON.stringify(mocks.streamedMessages[0])).not.toContain('Older successful shell result omitted');
  });

  it('applies ephemeral control to every request but never durable conversation/events', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'finish', finishReason: 'stop'}], responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('/fleet audit', '/fleet audit', [], cb, 0, false, false, undefined, undefined, {ephemeralControl: 'PRIVATE FLEET CONTROL'});
    expect(JSON.stringify(mocks.streamedMessages)).toContain('PRIVATE FLEET CONTROL');
    expect(JSON.stringify(cb.conversationSets)).not.toContain('PRIVATE FLEET CONTROL');
    expect(JSON.stringify(cb.events)).not.toContain('PRIVATE FLEET CONTROL');
    expect(JSON.stringify(cb.events)).toContain('/fleet audit');
    expect(JSON.stringify(cb.events)).toContain('/fleet audit');
  });

  it('folds user-command records into the next user turn as one user message', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'finish', finishReason: 'stop'}], responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const cb = makeCallbacks();
    const record = {role: 'user', content: '<haze_user_command>\ncommand: ls -la\n</haze_user_command>'};
    cb.conversationSets.push([{role: 'assistant', content: 'earlier'}, record]);
    await runAgentTurn('what files are here?', undefined, [], cb, 0, false, false, undefined, undefined);
    const userMessages = mocks.streamedMessages.at(-1)!.filter(message => message.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.content).toContain('command: ls -la');
    expect(userMessages[0]!.content).toContain('what files are here?');
    // The stored conversation keeps one user turn (records + text), not two user messages.
    const storedUsers = (cb.conversationSets.at(-1) as Array<{role: string; content: unknown}>).filter(message => message.role === 'user');
    expect(storedUsers).toHaveLength(1);
    expect(String(storedUsers[0]!.content)).toContain('command: ls -la');
  });

  it('forwards modelOverride (and cwd) to modelWithConfig for both the session and no-session branches', async () => {
    const modelWithConfigCalls: Array<{cwd?: string; modelSelector?: string} | undefined> = [];
    vi.doMock('../../../src/llm/client.js', () => ({
      modelWithConfig: vi.fn(async (opts?: {cwd?: string; modelSelector?: string}) => {
        modelWithConfigCalls.push(opts);
        return {
          model: {id: 'mock'},
          config: {providerName: 'openai', baseURL: 'https://x/v1', modelName: 'gpt-4o-mini', cacheKey: 'k', capabilities: {}},
        };
      }),
      providerRequestSettings: () => ({}),
    }));
    vi.doMock('../../../src/llm/requestContext.js', () => ({
      assembleRequestContext: vi.fn(async () => ({systemPrompt: '', availableTools: {}, toolCategories: new Map()})),
    }));
    vi.doMock('../../../src/llm/mcp.js', () => ({closeMcpClients: vi.fn(async () => undefined)}));
    vi.doMock('ai', async () => {
      const actual = await vi.importActual<typeof import('ai')>('ai');
      class NoopAgent {
        stream() {
          return {stream: (async function* () { yield {type: 'finish', finishReason: 'stop'}; })(), response: Promise.resolve({messages: []}), responseMessages: Promise.resolve([])};
        }
      }
      return {...actual, ToolLoopAgent: NoopAgent, isStepCount: (n: number) => ({steps: n})};
    });
    vi.resetModules();
    const {runAgentTurn} = await import('../../../src/cli/commands/streaming.js');
    // No session: cwd must still be forwarded (undefined) alongside the selector so the
    // cache-seed behavior matches the no-override path.
    await runAgentTurn('hi', undefined, [], makeCallbacks(), 0, false, false, undefined, 'openai:gpt-4o-mini');
    expect(modelWithConfigCalls[0]).toEqual({cwd: undefined, modelSelector: 'openai:gpt-4o-mini'});
    // Session present: its cwd is forwarded.
    await runAgentTurn('hi', undefined, [], makeCallbacks(), 0, false, false, {start: new Date(), cwd: '/work'}, 'openai:gpt-4o-mini');
    expect(modelWithConfigCalls[1]).toEqual({cwd: '/work', modelSelector: 'openai:gpt-4o-mini'});
  });
});

describe('runAgentTurn: context-fallback warning', () => {
  const fallbackHandle = (modelName: string): FakeModelHandle => ({
    model: {modelId: 'test'},
    config: {providerName: 'test', baseURL: 'http://x', modelName, cacheKey: 'k', capabilities: {}, contextWindowSource: 'default-fallback', contextWindowTokens: 32_768},
  });
  const settingsHandle = (modelName: string): FakeModelHandle => ({
    model: {modelId: 'test'},
    config: {providerName: 'test', baseURL: 'http://x', modelName, cacheKey: 'k', capabilities: {}, contextWindowSource: 'settings', contextWindowTokens: 200_000},
  });
  const answer = [{type: 'text-delta', text: 'Here is the answer.'}, {type: 'finish', finishReason: 'stop'}];
  const warningCount = (cb: ReturnType<typeof makeCallbacks>) => cb.messages.filter(m => m.role === 'system' && /No context-window data for/.test(m.text)).length;

  it('shows once per session for the same model, not on every turn', async () => {
    const {runAgentTurn} = await loadStreaming({modelHandle: fallbackHandle('mystery-model'), streamParts: answer});
    const cb = makeCallbacks();
    const session: PromptSessionLike = {start: new Date(), cwd: '/w'};
    await runAgentTurn('hello', undefined, [], cb, 0, false, false, session);
    await runAgentTurn('hello again', undefined, [], cb, 0, false, false, session);
    expect(warningCount(cb)).toBe(1);
    // The observed context_budget stream event still fires every turn.
    expect(cb.events.filter(event => event.type === 'context_budget')).toHaveLength(2);
  });

  it('warns again once after a model switch to another fallback model, and not for a known-window model', async () => {
    const session: PromptSessionLike = {start: new Date(), cwd: '/w'};
    const first = await loadStreaming({modelHandle: fallbackHandle('model-a'), streamParts: answer});
    const cbA = makeCallbacks();
    await runAgentTurnVia(first, 'hello', cbA, session);
    expect(warningCount(cbA)).toBe(1);

    // Switch to a model with real limits: no warning.
    const second = await loadStreaming({modelHandle: settingsHandle('model-b'), streamParts: answer});
    const cbB = makeCallbacks();
    await runAgentTurnVia(second, 'hello', cbB, session);
    expect(warningCount(cbB)).toBe(0);

    // Switch to another fallback model: warns exactly once more.
    const third = await loadStreaming({modelHandle: fallbackHandle('model-c'), streamParts: answer});
    const cbC = makeCallbacks();
    await runAgentTurnVia(third, 'hello', cbC, session);
    await runAgentTurnVia(third, 'again', cbC, session);
    expect(warningCount(cbC)).toBe(1);
  });

  it('warns again at the start of a new session for the same model', async () => {
    const {runAgentTurn} = await loadStreaming({modelHandle: fallbackHandle('mystery-model'), streamParts: answer});
    const first = makeCallbacks();
    await runAgentTurn('hello', undefined, [], first, 0, false, false, {start: new Date(), cwd: '/w'});
    expect(warningCount(first)).toBe(1);
    // A fresh session object (new/resume) warns once at its start, then stays quiet.
    const second = makeCallbacks();
    const session: PromptSessionLike = {start: new Date(), cwd: '/w'};
    await runAgentTurn('hello', undefined, [], second, 0, false, false, session);
    await runAgentTurn('again', undefined, [], second, 0, false, false, session);
    expect(warningCount(second)).toBe(1);
  });
});

interface PromptSessionLike {start?: Date; cwd?: string; contextFallbackWarned?: string}

async function runAgentTurnVia(module: {runAgentTurn: (value: string, displayValue: string | undefined, contextFiles: never[], callbacks: ReturnType<typeof makeCallbacks>, retryAttempt: number, retrying: boolean, overflow: boolean, session: PromptSessionLike) => Promise<unknown>}, value: string, cb: ReturnType<typeof makeCallbacks>, session: PromptSessionLike) {
  await module.runAgentTurn(value, undefined, [] as never[], cb, 0, false, false, session);
}

describe('runAgentTurn: no model', () => {
  it('emits a system message and returns cleanly when no provider is configured', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: undefined,
    });
    const cb = makeCallbacks();
    await runAgentTurn('hi', undefined, [], cb);
    expect(cb.messages.some((m) => m.role === 'assistant' && /No model provider configured/.test(m.text))).toBe(true);
    expect(cb.events.at(-1)?.type).toBe('turn_end');
  });

  it('skips the user-message add when retrying an existing request', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: undefined,
    });
    const cb = makeCallbacks();
    await runAgentTurn('retry', undefined, [], cb, 1, true);
    expect(cb.messages.find((m) => m.role === 'user' && m.text === 'retry')).toBeUndefined();
  });
});

describe('runAgentTurn: stream handling', () => {
  it('streams text-delta parts into a single assistant message', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [
        {type: 'text-delta', id: 'a1', text: 'Hello'},
        {type: 'text-delta', id: 'a1', text: ' world'},
        {type: 'finish', finishReason: 'stop'},
      ],
      responseMessages: [{role: 'assistant', content: 'Hello world'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('go', undefined, [], cb);
    const assistant = cb.messages.find((m) => m.role === 'assistant');
    expect(assistant?.text).toBe('Hello world');
  });

  it('rolls ToolLoopAgent at completed steps without rewriting the provider prefix', async () => {
    const firstResponse = [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'printf cache-prefix'}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'printf cache-prefix'}, output: {type: 'json', value: {ok: true, stdout: 'cache-prefix'}}}]},
    ];
    const finalResponse = [{role: 'assistant', content: 'Work completed successfully.'}];
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      callStepEnds: [
        [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell', input: {command: 'printf cache-prefix'}}], toolResults: [{}], finishReason: 'tool-calls', response: {messages: firstResponse}}],
        [{stepNumber: 0, text: 'Work completed successfully.', toolCalls: [], finishReason: 'stop', response: {messages: finalResponse}}],
      ],
      callStreams: [
        [
          {type: 'tool-input-start', id: 't1', toolName: 'shell'},
          {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'printf cache-prefix'}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'printf cache-prefix'}, output: {ok: true, stdout: 'cache-prefix'}},
          {type: 'finish', finishReason: 'tool-calls'},
        ],
        [{type: 'text-delta', text: 'Work completed successfully.'}, {type: 'finish', finishReason: 'stop'}],
      ],
      callResponseMessages: [firstResponse, finalResponse],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('run the command', undefined, [], cb);

    expect(outcome).toMatchObject({status: 'complete'});
    expect(mocks.agentOptions).toHaveLength(2);
    expect(mocks.agentOptions.every(options => JSON.stringify(options.stopWhen) === JSON.stringify({steps: 1}))).toBe(true);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(mocks.streamedMessages[1]).toEqual([...mocks.streamedMessages[0], ...firstResponse]);
    expect(cb.events.filter(event => event.type === 'resource_rollover')).toEqual([
      expect.objectContaining({prefixPreserved: true, completedSteps: 1, toolCalls: 1}),
    ]);
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
  });

  it('activates a loaded group in the next epoch, wrapped in the tool budget', async () => {
    const groups = new Set<ToolGroup>();
    const gitStatus = tool({description: 'status', inputSchema: z.object({}), execute: async () => ({ok: true, branch: 'main'})});
    const deferredTools = {gitStatus};
    const loader = createToolGroupLoader(deferredTools, groups);
    mocks.assembleContextResult = {
      systemPrompt: 'You are haze.',
      availableTools: {loadToolGroup: loader, shell: tool({inputSchema: z.object({}), execute: async () => ({ok: true})})},
      deferredTools,
      executionScope: {loadedToolGroups: groups, mutationPolicy: {scope: 'shared'}, coordinator: {scope: 'shared'}},
      toolCategories: new Map([['loadToolGroup', 'builtin'], ['shell', 'builtin']]),
    };
    const firstResponse = [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: 't1', toolName: 'loadToolGroup', input: {group: 'git-read'}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'loadToolGroup', output: {type: 'json', value: {ok: true}}}]},
    ];
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      executeAtEpoch: {1: {name: 'loadToolGroup', input: {group: 'git-read'}}, 2: {name: 'gitStatus', input: {}}},
      callStepEnds: [
        [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'loadToolGroup', input: {group: 'git-read'}}], toolResults: [{}], finishReason: 'tool-calls', response: {messages: firstResponse}}],
        [{stepNumber: 0, text: 'Done.', toolCalls: [], finishReason: 'stop', response: {messages: [{role: 'assistant', content: 'Done.'}]}}],
      ],
      callStreams: [
        [{type: 'tool-input-start', id: 't1', toolName: 'loadToolGroup'}, {type: 'tool-call', toolCallId: 't1', toolName: 'loadToolGroup', input: {group: 'git-read'}}, {type: 'tool-result', toolCallId: 't1', toolName: 'loadToolGroup', output: {ok: true}}, {type: 'finish', finishReason: 'tool-calls'}],
        [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
      ],
      callResponseMessages: [firstResponse, [{role: 'assistant', content: 'Done.'}]],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('Investigate this problem', undefined, [], cb);
    expect(outcome.status).toBe('complete');
    expect(mocks.agentToolNames[0]).not.toContain('gitStatus');
    expect(mocks.agentToolNames[1]).toContain('gitStatus');
    expect(mocks.executedToolResults).toEqual([expect.objectContaining({ok: true, group: 'git-read'}), {ok: true, branch: 'main'}]);
    expect(cb.events.filter(event => event.type === 'resource_rollover')).toContainEqual(expect.objectContaining({prefixPreserved: false, reason: 'request-policy-change'}));
  });

  it('records tool_start, tool_call, and tool_result events with status changes', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [
        {type: 'tool-input-start', id: 't1', toolName: 'shell'},
        {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}},
        {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, output: {ok: true, stdout: 'x'}},
        {type: 'finish', finishReason: 'stop'},
      ],
      responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('run', undefined, [], cb);
    expect(cb.events.find((e) => e.type === 'tool_start')).toBeDefined();
    expect(cb.events.filter((e) => e.type === 'tool_end')).toHaveLength(1);
  });

  it('measures only execution time, not streamed tool-input generation time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [
        {type: 'tool-input-start', id: 't1', toolName: 'shell', testNow: 1_000},
        {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, testNow: 101_000},
        {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, output: {ok: true}, testNow: 101_025},
        {type: 'text-delta', text: 'Done.'},
        {type: 'finish', finishReason: 'stop'},
      ],
    });
    const cb = makeCallbacks();
    await runAgentTurn('run', undefined, [], cb);
    expect(cb.events.find(event => event.type === 'tool_end')).toMatchObject({durationMs: 25});
  });

  it('publishes structured tool failure consistently to events, logs, work state, and status', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [
        {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'npm test'}},
        {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: false, code: 1, validationSummary: {kind: 'test', status: 'failed', summaryText: 'test failed: 1 failed test', failedFiles: [], failedTests: ['suite'], diagnostics: [], rawOutputTruncated: false}}},
        {type: 'text-delta', text: 'The validation failed and remains unresolved.'},
        {type: 'finish', finishReason: 'stop'},
      ],
    });
    const logEntries: Array<{toolResult?: {success: boolean}}> = [];
    const workStates: Array<{validations: Array<{status: string}>}> = [];
    const cb = makeCallbacks();
    cb.log = {id: 'test', file: 'unused', writer: {append: async (entry: {toolResult?: {success: boolean}}) => { logEntries.push(entry); }}} as never;
    cb.setWorkState = (state: {validations: Array<{status: string}>}) => { workStates.push(structuredClone(state)); };
    const outcome = await runAgentTurn('run tests', undefined, [], cb);
    await new Promise(resolve => queueMicrotask(resolve));
    expect(cb.events.find(event => event.type === 'tool_end')).toMatchObject({success: false});
    expect(logEntries.find(entry => entry.toolResult)?.toolResult?.success).toBe(false);
    expect(workStates.some(state => state.validations.some(validation => validation.status === 'failed'))).toBe(true);
    expect(outcome).toMatchObject({status: 'failed'});
  });

  it('reports complete for a ready voluntary final at the hard step budget boundary (RT-02)', async () => {
    // Budget exhaustion is a safety ceiling against runaway turns, not a marker
    // of incompleteness: a voluntary `stop` with a substantive answer and ready
    // completion evidence is complete even when the step budget is exhausted.
    // This aligns decideTerminalStatus with classifyTerminalOutcome, which
    // already classified this shape goal-complete while the status adapter
    // reported failed (live regression: the review session's goal 1 ended
    // failed/blocked with finishCause 'stop', 5/5 tasks, and a delivered report).
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      stepEnds: Array.from({length: 64}, (_, stepNumber) => ({stepNumber, text: '', toolCalls: []})),
      streamParts: [{type: 'text-delta', text: 'A final answer arrived after the budget boundary, with all declared work done.'}, {type: 'finish', finishReason: 'stop'}],
    });
    await expect(runAgentTurn('work', undefined, [], makeCallbacks())).resolves.toMatchObject({status: 'complete'});
  });

  it('still fails at the hard step budget boundary without a substantive final (RT-02)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      stepEnds: Array.from({length: 64}, (_, stepNumber) => ({stepNumber, text: '', toolCalls: []})),
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    await expect(runAgentTurn('work', undefined, [], makeCallbacks())).resolves.toMatchObject({status: 'failed'});
  });
});

describe('restrictToRescueTools (F-08)', () => {
  it('keeps only built-in mutation and validation-capable tools', () => {
    const tools = {
      readFile: {description: 'r'},
      grep: {description: 'g'},
      editFile: {description: 'e'},
      writeFile: {description: 'w'},
      replaceLines: {description: 'l'},
      shell: {description: 'b'},
      someMcpTool: {description: 'm'},
    };
    expect(Object.keys(restrictToRescueTools(tools as never)).sort()).toEqual(['editFile', 'replaceLines', 'shell', 'writeFile']);
  });

  it('returns an empty set when nothing qualifies instead of the full tool set', () => {
    const tools = {readFile: {description: 'r'}, grep: {description: 'g'}, mcp: {description: 'm'}};
    expect(restrictToRescueTools(tools as never)).toEqual({});
  });
});

describe('runAgentTurn: error paths', () => {
  it('recovers from context overflow by compacting and retrying once', async () => {
    let compactCalled = false;
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      contextOverflow: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    cb.compactConversation = () => {
      compactCalled = true;
      return true;
    };
    await runAgentTurn('big', undefined, [], cb);
    expect(compactCalled).toBe(true);
    expect(mocks.assembledCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('shrinks the message budget progressively across overflow retries, then checkpoints (Pillar 1.4)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      overflowCalls: [1, 2, 3],
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    cb.compactConversation = () => true;
    const outcome = await runAgentTurn('huge', undefined, [], cb);
    // Two bounded compact-and-retry attempts at shrinking budgets (60%, 36%)...
    expect(cb.messages.some(m => /60% of the message budget/.test(m.text))).toBe(true);
    expect(cb.messages.some(m => /36% of the message budget/.test(m.text))).toBe(true);
    // ...then the third overflow checkpoints the goal instead of hard-failing.
    expect(cb.messages.some(m => /pausing the goal with a checkpoint/.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'failed', resume: {kind: 'incomplete-goal', reason: 'context_exhausted'}});
    expect(mocks.assembledCalls).toHaveLength(3);
    // Compaction observability rides the two retry attempts (the checkpoint
    // attempt deliberately does not compact — it pauses instead).
    expect(cb.events.filter(event => event.type === 'compaction_start' && event.reason === 'overflow')).toHaveLength(2);
    expect(cb.events.filter(event => event.type === 'compaction_end' && event.reason === 'overflow' && event.compacted)).toHaveLength(2);
  });

  it('reports honestly when the mode cannot compact instead of a misleading history message (F-10)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      contextOverflow: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    // No compactConversation callback at all (the pre-F-10 headless shape).
    delete (cb as {compactConversation?: unknown}).compactConversation;
    await runAgentTurn('big', undefined, [], cb);
    expect(cb.messages.some((m) => /does not attempt automatic compaction/.test(m.text))).toBe(true);
    expect(cb.messages.some((m) => /not enough conversation history/.test(m.text))).toBe(false);
    expect(cb.events.find((event) => event.type === 'context_overflow')).toMatchObject({recovered: false});
  });

  it('reports insufficient history only when compaction was available and declined it (F-10)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      contextOverflow: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    cb.compactConversation = () => false;
    await runAgentTurn('big', undefined, [], cb);
    expect(cb.messages.some((m) => /not enough conversation history to compact/.test(m.text))).toBe(true);
  });

  it('reuses one execution scope and reapplies ephemeral control across retries', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      retryable: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'done'}],
    });
    const promise = runAgentTurn('/fleet audit', undefined, [], makeCallbacks(), 0, false, false, undefined, undefined, {ephemeralControl: 'PRIVATE FLEET CONTROL'});
    await vi.runAllTimersAsync();
    await promise;
    expect(mocks.assembledCalls).toHaveLength(2);
    const first = mocks.assembledCalls[0] as {executionScope: unknown};
    const second = mocks.assembledCalls[1] as {input: {executionScope?: unknown}};
    expect(second.input.executionScope).toBe(first.executionScope);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(mocks.streamedMessages.every(messages => JSON.stringify(messages).includes('PRIVATE FLEET CONTROL'))).toBe(true);
  });

  it('retries a retryable error up to maxRetries with backoff', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      retryable: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('flaky', undefined, [], cb);
    await vi.runAllTimersAsync();
    await promise;
    expect(cb.messages.some((m) => /Transient model error/.test(m.text))).toBe(true);
    expect(cb.messages.some((m) => /retrying attempt 1\/2/.test(m.text))).toBe(true);
    expect(cb.events.filter(event => event.type === 'turn_start')).toHaveLength(1);
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    vi.useRealTimers();
  });

  it('emits a model-call-failed assistant message for non-retryable errors after retries are exhausted', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      retryable: true,
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('exhaust', undefined, [], cb, 2, true);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(cb.messages.some((m) => /Model call failed/.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'failed'});
    vi.useRealTimers();
  });
});

describe('runAgentTurn: mid-turn compaction (Pillar 1.5)', () => {
  it('compacts at the epoch boundary with an LLM summary when the older half is large', async () => {
    // Pre-seeded durable history (~12K estimated tokens) fits the ~26.8K
    // message budget at attempt setup, so no setup compaction fires; the
    // first epoch's huge assistant response pushes the estimate over the
    // budget, triggering boundary compaction with an older half ≥ the LLM
    // threshold.
    const seeded: Array<{role: string; content: string}> = [];
    for (let index = 0; index < 10; index++) {
      seeded.push({role: 'user', content: `earlier request ${index} ${'a'.repeat(4_000)}`});
      seeded.push({role: 'assistant', content: `earlier answer ${index} ${'b'.repeat(4_000)}`});
    }
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}, contextWindowTokens: 30_000, maxOutputTokens: 2_000},
      },
      callStepEnds: [[{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}], finishReason: 'tool-calls'}], []],
      callStreams: [
        [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}, {type: 'finish', finishReason: 'tool-calls'}],
        [{type: 'text-delta', text: 'The work is complete and validated.'}, {type: 'finish', finishReason: 'stop'}],
      ],
      callResponseMessages: [
        [
          {role: 'assistant', content: [{type: 'text', text: 'W'.repeat(100_000)}, {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}]},
          {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', output: {ok: true, stdout: 'src'}}]},
        ],
        [{role: 'assistant', content: 'done'}],
      ],
    });
    const cb = makeCallbacks();
    cb.setConversation(seeded as never);
    const compactionAudit: Array<{method: string; olderCount: number; keptCount: number; summary: string}> = [];
    Object.assign(cb, {recordCompaction: (entry: {method: string; olderCount: number; keptCount: number; summary: string}) => compactionAudit.push(entry)});
    const outcome = await runAgentTurn('continue the work', undefined, [], cb);
    // The LLM summarization ran once and its summary leads the next request.
    expect(mocks.generateTextCalls).toHaveLength(1);
    const prompt = (mocks.generateTextCalls[0] as {prompt: string}).prompt;
    expect(prompt).toContain('<older_conversation>');
    expect(cb.events.find(event => event.type === 'compaction_start')).toMatchObject({reason: 'threshold', method: 'llm'});
    expect(cb.events.find(event => event.type === 'compaction_end')).toMatchObject({reason: 'threshold', method: 'llm', compacted: true});
    // The durable audit entry (Pillar 1.7) rides the same rewrite.
    expect(compactionAudit).toHaveLength(1);
    expect(compactionAudit[0]).toMatchObject({method: 'llm'});
    expect(compactionAudit[0].summary).toContain('MODEL SUMMARY');
    const secondEpoch = mocks.streamedMessages[1] as Array<{role: string; content: unknown}>;
    expect(secondEpoch.length).toBeGreaterThan(0);
    expect(secondEpoch.length).toBeLessThan(seeded.length + 3);
    const first = secondEpoch[0] as {role: string; content: string};
    expect(first.role).toBe('user');
    expect(first.content).toContain('<haze_compaction source="data">');
    expect(first.content).toContain('MODEL SUMMARY');
    // The compacted conversation was committed to session state (controls-free).
    expect(cb.getConversation().length).toBeLessThan(seeded.length + 3);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('falls back to the heuristic excerpt when the LLM summary fails', async () => {
    mocks.generateTextFails = true;
    const seeded: Array<{role: string; content: string}> = [];
    for (let index = 0; index < 10; index++) {
      seeded.push({role: 'user', content: `earlier request ${index} ${'a'.repeat(4_000)}`});
      seeded.push({role: 'assistant', content: `earlier answer ${index} ${'b'.repeat(4_000)}`});
    }
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}, contextWindowTokens: 30_000, maxOutputTokens: 2_000},
      },
      callStepEnds: [[{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}], finishReason: 'tool-calls'}], []],
      callStreams: [
        [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}, {type: 'finish', finishReason: 'tool-calls'}],
        [{type: 'text-delta', text: 'The work is complete and validated.'}, {type: 'finish', finishReason: 'stop'}],
      ],
      callResponseMessages: [
        [
          {role: 'assistant', content: [{type: 'text', text: 'W'.repeat(100_000)}, {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}]},
          {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', output: {ok: true, stdout: 'src'}}]},
        ],
        [{role: 'assistant', content: 'done'}],
      ],
    });
    const cb = makeCallbacks();
    cb.setConversation(seeded as never);
    const outcome = await runAgentTurn('continue the work', undefined, [], cb);
    const start = cb.events.find(event => event.type === 'compaction_start');
    const end = cb.events.find(event => event.type === 'compaction_end') as {method?: string; compacted?: boolean; error?: string};
    expect(start).toMatchObject({method: 'llm'});
    // The failed LLM summary surfaces truthfully and the heuristic excerpt still compacts.
    expect(end?.method).toBe('heuristic');
    expect(end?.compacted).toBe(true);
    expect(end?.error).toContain('llm summary failed');
    expect(outcome).toMatchObject({status: 'complete'});
  });
});

describe('runAgentTurn: abort', () => {
  it('emits a "Thinking aborted" system message when aborted', async () => {
    let abortControllerRef: AbortController | undefined;
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      hangUntilAbort: true,
    });
    const cb = makeCallbacks();
    cb.setAbortController = (controller) => {
      abortControllerRef = controller;
    };
    const promise = runAgentTurn('quit', undefined, [], cb);
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    abortControllerRef?.abort();
    const outcome = await promise;
    expect(cb.messages.some((m) => m.role === 'system' && /aborted/i.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'aborted'});
  });
});

describe('runAgentTurn: model-stream idle timeout', () => {
  const stallModelHandle = {
    model: {modelId: 'test'},
    config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
  };

  // Integration scenario from the field report: successful tool steps, then the
  // next stream hangs, the idle timer fires, a bounded retry resumes from the
  // salvaged step, and the turn ends with exactly one turn_end.
  it('treats an idle stall as retryable, resumes from the salvaged step, and completes', async () => {
    vi.useFakeTimers();
    const salvagedStep = [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', output: {ok: true, stdout: 'src'}}]},
    ];
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      stallCalls: [1],
      stepEnds: [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}], response: {messages: salvagedStep}}],
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, output: {ok: true, stdout: 'src'}},
        ],
        [{type: 'text-delta', text: 'The inspection finished and the requested summary is complete.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('inspect the project', undefined, [], cb);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(cb.events.filter(event => event.type === 'turn_start')).toHaveLength(1);
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    expect(cb.events.find(event => event.type === 'timeout')).toMatchObject({phase: 'model-stream', stallEmission: 'none', retryEligible: true});
    expect(cb.events.find(event => event.type === 'retry')).toMatchObject({attempt: 1});
    expect(cb.messages.some(m => m.role === 'system' && /Model stream stalled for 5 minutes; retrying attempt 1\/2/.test(m.text))).toBe(true);
    // The retry resumed from the salvaged conversation: exactly one user message
    // and the completed step's tool messages ride along instead of being re-run.
    expect(mocks.streamedMessages).toHaveLength(2);
    const retryMessages = mocks.streamedMessages[1] as Array<{role: string}>;
    expect(retryMessages.filter(message => message.role === 'user')).toHaveLength(1);
    expect(retryMessages.some(message => message.role === 'tool')).toBe(true);
    expect(outcome).toMatchObject({status: 'complete'});
    expect(outcome.resume).toBeUndefined();
  });

  it('gives loopback/local providers the patient 30-minute idle window by default', async () => {
    vi.useFakeTimers();
    const salvagedStep = [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', output: {ok: true, stdout: 'src'}}]},
    ];
    // Local inference servers emit no bytes during prompt ingestion/hidden
    // reasoning, so the built-in idle window is much longer for them.
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'lmstudio', baseURL: 'http://localhost:1234/v1', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      stallCalls: [1],
      stepEnds: [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}], response: {messages: salvagedStep}}],
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, output: {ok: true, stdout: 'src'}},
        ],
        [{type: 'text-delta', text: 'The inspection finished and the requested summary is complete.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('inspect the project', undefined, [], cb);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(cb.events.find(event => event.type === 'timeout')).toMatchObject({phase: 'model-stream', timeoutMs: 30 * 60_000, retryEligible: true});
    expect(cb.messages.some(m => m.role === 'system' && /Model stream stalled for 30 minutes; retrying attempt 1\/2/.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('routes an aborted terminated response through idle-stall recovery instead of tool-only completion', async () => {
    vi.useFakeTimers();
    const salvagedStep = [
      {role: 'assistant', content: [{type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}}]},
      {role: 'tool', content: [{type: 'tool-result', toolCallId: 't1', toolName: 'shell', output: {ok: true, stdout: 'src'}}]},
    ];
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      stallCalls: [1],
      stalledResponseError: 'terminated',
      stepEnds: [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}], response: {messages: salvagedStep}}],
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'shell', input: {command: 'ls'}, output: {ok: true, stdout: 'src'}},
        ],
        [{type: 'text-delta', text: 'The retried step completed normally.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('inspect the project', undefined, [], cb);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(cb.events.find(event => event.type === 'retry')).toMatchObject({attempt: 1});
    expect(cb.messages.some(m => m.text === 'Tool work ended without a substantive final answer.')).toBe(false);
    expect(cb.messages.some(m => /Model stream stalled for 5 minutes; retrying attempt 1\/2/.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('pauses with a resume affordance when idle retries are exhausted', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      stallCalls: [1, 2, 3],
      stepEnds: [{stepNumber: 0, text: '', toolCalls: [{toolCallId: 't1', toolName: 'shell'}]}],
      callStreams: [[{type: 'finish', finishReason: 'tool-calls'}]],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('plan the feature', undefined, [], cb);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    // Two bounded retries (three stalled attempts), then pause — never a retry loop.
    expect(mocks.streamedMessages).toHaveLength(3);
    expect(cb.events.filter(event => event.type === 'retry')).toHaveLength(2);
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    expect(cb.messages.some(m => m.role === 'system' && /Model stream stalled for 5 minutes; unfinished task paused after step \d+\. Press R to retry/.test(m.text))).toBe(true);
    expect(cb.messages.some(m => /Thinking aborted/.test(m.text))).toBe(false);
    expect(outcome).toMatchObject({status: 'failed', resume: {kind: 'model-stream-idle', request: 'plan the feature', retryAttempt: 2}});
  });

  it('does not auto-retry an idle stall after the stalled step emitted partial text', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      stallCalls: [1],
      callStreams: [[{type: 'text-delta', text: 'Half of an answ'}]],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('explain the module', undefined, [], cb);
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(cb.events.find(event => event.type === 'retry')).toBeUndefined();
    expect(cb.events.find(event => event.type === 'timeout')).toMatchObject({stallEmission: 'text', retryEligible: false});
    expect(cb.messages.some(m => m.role === 'system' && /unfinished task paused\. Press R to retry/.test(m.text))).toBe(true);
    expect(outcome).toMatchObject({status: 'failed', resume: {kind: 'model-stream-idle'}});
  });

  it('distinguishes the absolute turn deadline from a user abort', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      hangUntilAbort: true,
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('long work', undefined, [], cb, 0, false, false, undefined, undefined, {turnDeadlineMs: 5_000});
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(cb.events.find(event => event.type === 'timeout')).toMatchObject({phase: 'turn'});
    expect(cb.messages.some(m => m.role === 'system' && /turn budget elapsed/.test(m.text))).toBe(true);
    expect(cb.messages.some(m => /Thinking aborted/.test(m.text))).toBe(false);
    expect(outcome).toMatchObject({status: 'aborted'});
  });

  it('imposes no default absolute turn deadline: no deadline timer is armed without an explicit one', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done.'}, {type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'done'}],
    });
    await runAgentTurn('ordinary work', undefined, [], makeCallbacks());
    // The former 30-minute default must not arm any absolute deadline; only an
    // explicit --timeout / goal budget does.
    expect(mocks.deadlineCalls).toEqual([]);
    // Sanity: an explicit deadline still arms exactly one, with the full budget
    // (small scheduling jitter under load may shave a millisecond).
    await runAgentTurn('bounded work', undefined, [], makeCallbacks(), 0, false, false, undefined, undefined, {turnDeadlineMs: 5_000});
    expect(mocks.deadlineCalls).toHaveLength(1);
    expect(mocks.deadlineCalls[0]).toBeGreaterThan(4_900);
    expect(mocks.deadlineCalls[0]).toBeLessThanOrEqual(5_000);
  });

  it('forcibly settles an abort-ignoring stream at the turn deadline: bounded result, exactly-once close, quarantined late output', async () => {
    vi.useFakeTimers();
    mocks.assembleContextResult = {
      systemPrompt: 'sys',
      availableTools: {shell: {description: 'shell', execute: async () => ({ok: true})}},
      toolCategories: new Map([['shell', 'builtin']]),
      loadedMcp: {clients: [{close: async () => undefined}], tools: {}, errors: []},
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      ignoreAbort: true,
      latePartsAfterAbort: [{type: 'text-delta', text: 'late zombie output'}],
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('long work', undefined, [], cb, 0, false, false, undefined, undefined, {turnDeadlineMs: 5_000});
    await vi.runAllTimersAsync();
    const outcome = await promise;
    // Prompt terminal delivery even though the model stream never settled.
    expect(outcome).toMatchObject({status: 'aborted'});
    expect(cb.events.find(event => event.type === 'timeout')).toMatchObject({phase: 'turn'});
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    expect(cb.messages.some(m => m.role === 'system' && /turn budget elapsed/.test(m.text))).toBe(true);
    // Attempt-owned MCP clients close exactly once, from the forced teardown
    // (the mocked closeMcpClients records the call instead of closing).
    expect(mocks.closeMcpCalls).toHaveLength(1);
    // Late zombie output after settlement is quarantined: no further messages,
    // events, or reacquired resources — and never a second close.
    const messagesAfter = cb.messages.length;
    const eventsAfter = cb.events.length;
    await vi.runAllTimersAsync();
    await Promise.resolve();
    expect(cb.messages.length).toBe(messagesAfter);
    expect(cb.events.length).toBe(eventsAfter);
    expect(mocks.closeMcpCalls).toHaveLength(1);
  });

  it('forcibly settles an abort-ignoring stream after a user abort', async () => {
    vi.useFakeTimers();
    const {runAgentTurn} = await loadStreaming({
      modelHandle: stallModelHandle,
      ignoreAbort: true,
    });
    const cb = makeCallbacks();
    const promise = runAgentTurn('long work', undefined, [], cb);
    await vi.advanceTimersByTimeAsync(10);
    cb.controllers.at(-1)!.abort('user');
    await vi.runAllTimersAsync();
    const outcome = await promise;
    expect(outcome).toMatchObject({status: 'aborted'});
    expect(cb.messages.some(m => /Thinking aborted/.test(m.text))).toBe(true);
    expect(cb.events.filter(event => event.type === 'turn_end')).toHaveLength(1);
  });
});

describe('runAgentTurn: MCP cleanup', () => {
  it('closes MCP clients loaded for the request in the finally block', async () => {
    const closeMock = vi.fn(async () => undefined);
    mocks.assembleContextResult = {
      systemPrompt: 'sys',
      availableTools: {shell: {description: 'shell'}},
      toolCategories: new Map([['shell', 'builtin']]),
      loadedMcp: {clients: [{close: closeMock}], tools: {}, errors: []},
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('hi', undefined, [], cb);
    expect(mocks.closeMcpCalls.length).toBe(1);
  });

  it('surfaces MCP load errors as a system message', async () => {
    mocks.assembleContextResult = {
      systemPrompt: 'sys',
      availableTools: {},
      toolCategories: new Map(),
      loadedMcp: {clients: [], tools: {}, errors: ['mcp://broken failed to start']},
    };
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {
        model: {modelId: 'test'},
        config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}},
      },
      streamParts: [{type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    await runAgentTurn('hi', undefined, [], cb);
    expect(cb.messages.some((m) => m.role === 'system' && /mcp:\/\/broken/.test(m.text))).toBe(true);
  });
});

describe('runAgentTurn: bounded completion recovery', () => {
  const fullTools = {
    listFiles: {description: 'list', execute: async () => ({ok: true})},
    readFile: {description: 'read', execute: async () => ({ok: true})},
    grep: {description: 'grep', execute: async () => ({ok: true})},
    editFile: {description: 'edit', execute: async () => ({ok: true})},
    writeFile: {description: 'write', execute: async () => ({ok: true})},
    shell: {description: 'shell', execute: async () => ({ok: true})},
  };

  it('a normal successful turn makes no extra recovery call', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [{type: 'text-delta', text: 'Done, the file is written.'}, {type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('add a feature', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it.each(['validation-only', 'tool execution error'])('keeps a failure report without repair continuation: %s', async scenario => {
      const report = 'The check failed; no files were changed.';
      const {runAgentTurn} = await loadStreaming({
        modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
        availableTools: fullTools,
        streamParts: [
          {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}},
          {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: false, code: 1, validationSummary: {kind: 'test', status: 'failed', summaryText: 'failed', failedFiles: [], failedTests: ['suite'], diagnostics: [], rawOutputTruncated: false}}},
          ...(scenario === 'tool execution error' ? [
            {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}},
            {type: 'tool-error', toolCallId: 'e1', toolName: 'editFile', error: new Error('synthetic permission denied')},
          ] : []),
          {type: 'text-delta', text: report},
          {type: 'finish', finishReason: 'stop'},
        ],
        responseMessages: [{role: 'assistant', content: report}],
      });
      const cb = makeCallbacks();
      const outcome = await runAgentTurn(scenario === 'validation-only' ? 'run the tests' : 'implement a feature', undefined, [], cb);
      expect(mocks.streamedMessages).toHaveLength(1);
      expect(outcome.status).toBe('failed');
      expect(outcome.resume).toBeUndefined();
      expect(cb.getConversation()).toContainEqual({role: 'assistant', content: report});
  });

  it('a length finish triggers one continuation slice that writes the file and completes', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      availableTools: fullTools,
      callStreams: [
        // Main attempt: truncated mid-answer.
        [{type: 'text-delta', text: 'Here is the start of the'}, {type: 'finish', finishReason: 'length'}],
        // Recovery slice: finish writing the file, validate it, then a substantive answer.
        [
          {type: 'tool-call', toolCallId: 'w1', toolName: 'writeFile', input: {path: 'out.txt', content: 'done'}},
          {type: 'tool-result', toolCallId: 'w1', toolName: 'writeFile', input: {path: 'out.txt'}, output: {ok: true}},
          {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'cat out.txt'}},
          {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'cat out.txt'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'text-delta', text: 'Wrote out.txt.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('write out.txt with the result', undefined, [], cb);
    await new Promise(resolve => queueMicrotask(resolve));
    expect(mocks.streamedMessages).toHaveLength(2);
    // The recovery slice carries the continuation control, not a re-added user message.
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/truncated by the output-token limit/);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('a repeated length finish terminates cleanly (single continuation credit)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      callStreams: [
        [{type: 'text-delta', text: 'partial'}, {type: 'finish', finishReason: 'length'}],
        [{type: 'text-delta', text: 'still partial'}, {type: 'finish', finishReason: 'length'}],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('write a long answer', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(outcome).toMatchObject({status: 'failed'});
  });

  it('rescue near the tool-only boundary runs a restricted slice and saves the value', async () => {
    // 23 trailing tool-only steps exhaust the reserved boundary with no answer.
    const boundaryStepEnds = Array.from({length: RESCUE_BOUNDARY}, (_, i) => ({stepNumber: i, text: '', toolCalls: [{id: `c${i}`}]}));
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      availableTools: fullTools,
      callStepEnds: [
        boundaryStepEnds,
        [],
      ],
      callStreams: [
        [{type: 'finish', finishReason: 'stop'}],
        [
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: [{oldText: 'x', newText: 'y'}]}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test -- a.ts'}},
          {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test -- a.ts'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'text-delta', text: 'Applied the discovered fix to a.ts.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('add a feature to a.ts', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/tool-boundary without a substantive final answer/);
    // Rescue exposes only mutation + validation-capable tools; discovery/read are dropped.
    const rescueTools = Object.keys((mocks.agentOptions[1] as {tools?: Record<string, unknown>}).tools ?? {});
    expect(rescueTools).toContain('editFile');
    expect(rescueTools).toContain('writeFile');
    expect(rescueTools).toContain('shell');
    expect(rescueTools).not.toContain('listFiles');
    expect(rescueTools).not.toContain('readFile');
    expect(rescueTools).not.toContain('grep');
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('keeps the slice execution cap across a provider retry inside the rescue slice (C2)', async () => {
    // 23 trailing tool-only steps exhaust the reserved boundary with no answer,
    // so the main attempt proposes a two-call rescue slice. The rescue attempt
    // starts one mutation, then hits a retryable provider error; the retried
    // attempt runs inside the SAME slice and must inherit the spent allowance:
    // exactly one more execution, then blocked — never a re-armed cap.
    const boundaryStepEnds = Array.from({length: RESCUE_BOUNDARY}, (_, i) => ({stepNumber: i, text: '', toolCalls: [{id: `c${i}`}]}));
    const retryableError = new Error('Service overloaded (503)');
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      availableTools: fullTools,
      callStepEnds: [boundaryStepEnds, [], []],
      callStreams: [
        [{type: 'finish', finishReason: 'stop'}],
        [
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: [{oldText: 'x', newText: 'y'}]}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'error', error: retryableError},
        ],
        [{type: 'text-delta', text: 'Applied the fix to a.ts.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    await runAgentTurn('add a feature to a.ts', undefined, [], makeCallbacks());
    // Main + rescue + rescue-retry (later goal-continuation slices may follow).
    expect(mocks.streamedMessages.length).toBeGreaterThanOrEqual(3);
    const toolsOf = (call: number) => (mocks.agentOptions[call] as {tools: Record<string, {execute: () => Promise<unknown>}>}).tools;
    // One execution "during" the rescue attempt spends the shared slice state.
    await expect(toolsOf(1).editFile.execute()).resolves.toMatchObject({ok: true});
    // The retried attempt wraps the same shared slice budget: the second call
    // of the two-call slice is allowed…
    await expect(toolsOf(2).editFile.execute()).resolves.toMatchObject({ok: true});
    // …and the third is blocked before the underlying tool runs.
    await expect(toolsOf(2).shell.execute()).resolves.toMatchObject({ok: false, error: expect.stringMatching(/budget exhausted/)});
  });

  it('does not rescue a non-mutating (answer) request even at the boundary', async () => {
    const boundaryStepEnds = Array.from({length: RESCUE_BOUNDARY}, (_, i) => ({stepNumber: i, text: '', toolCalls: [{id: `c${i}`}]}));
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      availableTools: fullTools,
      callStepEnds: [boundaryStepEnds],
      callStreams: [[{type: 'finish', finishReason: 'stop'}]],
    });
    await runAgentTurn('explain how the module works', undefined, [], makeCallbacks());
    expect(mocks.streamedMessages).toHaveLength(1);
  });
});

describe('runAgentTurn: autonomous goal continuation', () => {
  const modelHandle = {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}};
  const tools = {
    readFile: {description: 'read', execute: async () => ({ok: true})},
    editFile: {description: 'edit', execute: async () => ({ok: true})},
    writeFile: {description: 'write', execute: async () => ({ok: true})},
    shell: {description: 'shell', execute: async () => ({ok: true})},
    writeTasks: {description: 'tasks', execute: async () => ({ok: true})},
  };
  const pendingTasksOutput = {ok: true, taskCount: 5, counts: {pending: 5, in_progress: 0, completed: 0}, summary: 'Tasks: 5 pending.'};
  const completedTasksOutput = {ok: true, taskCount: 5, counts: {pending: 0, in_progress: 0, completed: 5}, summary: 'Tasks: 5 completed.'};
  const passedValidation = (toolCallId: string) => [
    {type: 'tool-call', toolCallId, toolName: 'shell', input: {command: 'npm test'}},
    {type: 'tool-result', toolCallId, toolName: 'shell', input: {command: 'npm test'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
  ];

  it('continues automatically after a partial final while tasks are pending (roadmap regression)', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: pendingTasksOutput},
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'text-delta', text: 'Next unfinished action: wire the tool.'},
          {type: 'finish', finishReason: 'stop'},
        ],
        [{type: 'text-delta', text: 'Resuming work now.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    // The partial final was rejected: a continuation attempt started automatically.
    expect(mocks.streamedMessages.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/Continue the active goal/);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/pending or in progress/);
  });

  it('completes when the continuation finishes tasks and runs fresh validation, with no extra model call', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: pendingTasksOutput},
          {type: 'text-delta', text: 'Next unfinished action: wire the tool.'},
          {type: 'finish', finishReason: 'stop'},
        ],
        [
          ...passedValidation('v1'),
          {type: 'tool-call', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}, output: completedTasksOutput},
          {type: 'text-delta', text: 'All five tasks are done and validation passes.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(outcome).toMatchObject({status: 'complete', evidence: {recoveryUsed: {goal: 1}}});
    expect(outcome.evidence?.taskProgress).toEqual({total: 5, pending: 0, inProgress: 0, completed: 5});
    expect(outcome.resume).toBeUndefined();
  });

  it('returns an incomplete-goal checkpoint after repeated in-turn no-progress partial finals', async () => {
    const partial = [
      {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
      {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: pendingTasksOutput},
      {type: 'text-delta', text: 'Next unfinished action: wire the tool.'},
      {type: 'finish', finishReason: 'stop'},
    ];
    const again = [{type: 'text-delta', text: 'Still not started; next action remains.'}, {type: 'finish', finishReason: 'stop'}];
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStreams: [partial, again, again],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    // Main attempt + one corrective slice, then the in-turn guard trips and the
    // attempt ends with a resumable checkpoint (the goal supervisor pauses on
    // the second consecutive no-progress physical turn).
    expect(mocks.streamedMessages).toHaveLength(3);
    expect(outcome).toMatchObject({status: 'failed', resume: {kind: 'incomplete-goal', reason: 'pending_tasks', taskCounts: {total: 5, pending: 5}}});
    expect(outcome.resume?.goalId).toBeTruthy();
    expect(outcome.resume?.cycle).toBe(1);
  });

  it('keeps continuing across cycles while measurable progress accumulates', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: pendingTasksOutput},
          {type: 'text-delta', text: 'Next unfinished action: task one.'},
          {type: 'finish', finishReason: 'stop'},
        ],
        [
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'tool-call', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}, output: {ok: true, taskCount: 5, counts: {pending: 4, in_progress: 0, completed: 1}, summary: 'x'}},
          {type: 'text-delta', text: 'One task done; next up: task two.'},
          {type: 'finish', finishReason: 'stop'},
        ],
        [
          ...passedValidation('v1'),
          {type: 'tool-call', toolCallId: 't3', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't3', toolName: 'writeTasks', input: {tasks: []}, output: completedTasksOutput},
          {type: 'text-delta', text: 'All tasks complete and validation passes.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(3);
    expect(outcome).toMatchObject({status: 'complete', evidence: {recoveryUsed: {goal: 2}}});
  });

  it('returns an incomplete-goal checkpoint (never silent failure) when the step budget ends a tool-calls finish with tasks pending', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      stepEnds: Array.from({length: 64}, (_, stepNumber) => ({stepNumber, text: '', toolCalls: []})),
      streamParts: [
        {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
        {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: pendingTasksOutput},
        {type: 'text-delta', text: 'Next unfinished action remains.'},
        {type: 'finish', finishReason: 'tool-calls'},
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    // Budget was consumed by the main attempt; the tool-calls boundary must not
    // discard the recoverable goal — it ends the physical turn with a checkpoint.
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(outcome).toMatchObject({status: 'failed', resume: {kind: 'incomplete-goal', reason: 'pending_tasks'}, evidence: {budgetBoundary: true}});
    expect(outcome.evidence?.taskProgress).toEqual({total: 5, pending: 5, inProgress: 0, completed: 0});
  });

  it('does not continue when the declared task list is already complete', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      streamParts: [
        {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
        {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
        ...passedValidation('v1'),
        {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
        {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: completedTasksOutput},
        {type: 'text-delta', text: 'Everything is done.'},
        {type: 'finish', finishReason: 'stop'},
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('implement the roadmap feature', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(outcome).toMatchObject({status: 'complete', evidence: {recoveryUsed: {goal: 0}}});
  });

  it('does not force mutation/validation continuation on a plan request', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      streamParts: [{type: 'text-delta', text: 'Here is the requested plan.'}, {type: 'finish', finishReason: 'stop'}],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('create a plan for the refactor', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(outcome).toMatchObject({status: 'complete'});
  });

  it('rejects an unrelated green after a captured red, then completes when the same check passes', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStreams: [
        [
          // Red (P4): the failing repro runs on the unpatched state, before the edit.
          {type: 'tool-call', toolCallId: 'r1', toolName: 'shell', input: {command: 'npm test'}},
          {type: 'tool-result', toolCallId: 'r1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: false, code: 1, validationSummary: {kind: 'test', status: 'failed', summaryText: '1 failing', failedFiles: ['a.ts'], failedTests: ['suite'], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'tool-call', toolCallId: 'b1', toolName: 'shell', input: {command: 'npm run build'}},
          {type: 'tool-result', toolCallId: 'b1', toolName: 'shell', input: {command: 'npm run build'}, output: {ok: true, code: 0, validationSummary: {kind: 'build', status: 'passed', summaryText: 'build passed', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'text-delta', text: 'The build passes.'},
          {type: 'finish', finishReason: 'stop'},
        ],
        [
          // Green (P4): the same check now passes.
          ...passedValidation('v1'),
          {type: 'text-delta', text: 'Validation passes after the edit.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('fix the failing build in a.ts', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/captured pre-edit failing check/);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/same validation command/);
    expect(outcome).toMatchObject({status: 'complete', evidence: {validationOutcome: 'passed', redPair: 'satisfied', recoveryUsed: {goal: 1}}});
  });




  it('accepts a validated fix when no pre-edit failing check was captured', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      streamParts: [
        {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
        {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
        ...passedValidation('v1'),
        {type: 'text-delta', text: 'Fixed and validated.'},
        {type: 'finish', finishReason: 'stop'},
      ],
    });
    const cb = makeCallbacks();
    const outcome = await runAgentTurn('fix the login crash in the auth module', undefined, [], cb);
    expect(mocks.streamedMessages).toHaveLength(1);
    expect(outcome).toMatchObject({status: 'complete', evidence: {validationOutcome: 'passed'}});
    expect(outcome.evidence).not.toHaveProperty('redPair');
  });
});

describe('runAgentTurn: completion evidence', () => {
  it('surfaces validation evidence in the turn_end event', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      streamParts: [
        {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}},
        {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
        {type: 'text-delta', text: 'All tests pass.'},
        {type: 'finish', finishReason: 'stop'},
      ],
    });
    const cb = makeCallbacks();
    await runAgentTurn('add a feature', undefined, [], cb);
    const turnEnd = cb.events.find(event => event.type === 'turn_end') as {evidence?: {validationOutcome?: string; validationKind?: string; finishCause?: string}};
    expect(turnEnd?.evidence?.validationOutcome).toBe('passed');
    expect(turnEnd?.evidence?.validationKind).toBe('test');
    expect(turnEnd?.evidence?.finishCause).toBe('stop');
  });

  it('reports length recovery in the turn_end evidence', async () => {
    const {runAgentTurn} = await loadStreaming({
      modelHandle: {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}},
      callStreams: [
        [{type: 'text-delta', text: 'partial'}, {type: 'finish', finishReason: 'length'}],
        [{type: 'text-delta', text: 'completed now.'}, {type: 'finish', finishReason: 'stop'}],
      ],
    });
    const cb = makeCallbacks();
    await runAgentTurn('write a long doc', undefined, [], cb);
    const turnEnd = cb.events.find(event => event.type === 'turn_end') as {evidence?: {recoveryUsed?: {length?: boolean}}};
    expect(turnEnd?.evidence?.recoveryUsed?.length).toBe(true);
  });
});

describe('runAgentGoal: end-to-end across the real turn stack', () => {
  const modelHandle = {model: {modelId: 'test'}, config: {providerName: 't', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}}};
  const tools = {
    readFile: {description: 'read', execute: async () => ({ok: true})},
    editFile: {description: 'edit', execute: async () => ({ok: true})},
    shell: {description: 'shell', execute: async () => ({ok: true})},
    writeTasks: {description: 'tasks', execute: async () => ({ok: true})},
  };

  // The reproduced field failure: the turn exhausts its step budget with a
  // tool-calls finish, one task in progress, six pending, stale validation,
  // and a runtime-forced "next unfinished action" line. The supervisor must
  // start the next physical turn automatically and drive the goal to completion.
  it('auto-continues a tool-calls budget boundary with pending tasks and completes', async () => {
    const {runAgentGoal} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      // Turn 1 exhausts the step budget; turn 2 runs with an empty step script.
      callStepEnds: [Array.from({length: 64}, (_, stepNumber) => ({stepNumber, text: '', toolCalls: [{id: `c${stepNumber}`}], response: {messages: []}})), []],
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: {ok: true, taskCount: 7, counts: {pending: 6, in_progress: 1, completed: 0}, summary: 'x'}},
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'text-delta', text: 'Next unfinished action: wire the tool.'},
          {type: 'finish', finishReason: 'tool-calls'},
        ],
        [
          {type: 'tool-call', toolCallId: 'e2', toolName: 'editFile', input: {path: 'b.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e2', toolName: 'editFile', input: {path: 'b.ts'}, output: {ok: true}},
          {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}},
          {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'tool-call', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't2', toolName: 'writeTasks', input: {tasks: []}, output: {ok: true, taskCount: 7, counts: {pending: 0, in_progress: 0, completed: 7}, summary: 'x'}},
          {type: 'text-delta', text: 'All seven tasks are complete and validation passes.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const result = await runAgentGoal({request: 'implement the roadmap feature', contextFiles: [], callbacks: cb});
    expect(result).toMatchObject({status: 'complete', stopReason: 'completed', cycles: 2});
    // The marker nonce is created at process start; loadStreaming resets
    // modules, so read the fresh (post-reset) marker instance the turn stack
    // actually uses — the top-level static import holds a stale nonce.
    const {SYNTHETIC_CONTROL_MARKER: freshMarker} = await import('../../../src/core/agent/contextBudget.js');
    // The original user message is never duplicated: each physical turn's
    // request carries it exactly once (the synthetic control is a separate
    // runtime-injected user message), and the second turn rides the preserved
    // conversation with the continuation control.
    for (const request of mocks.streamedMessages) {
      const realUserMessages = (request as Array<{role: string; content?: unknown}>).filter(message => message.role === 'user' && !String(message.content ?? '').startsWith(freshMarker));
      expect(realUserMessages).toHaveLength(1);
    }
    expect(mocks.streamedMessages).toHaveLength(2);
    expect(JSON.stringify(mocks.streamedMessages[1])).toMatch(/Continue the active goal/);
    // Goal lifecycle events: one start, one continue between turns, one terminal end.
    expect(cb.events.filter(event => event.type === 'goal_start')).toHaveLength(1);
    expect(cb.events.filter(event => event.type === 'goal_continue')).toHaveLength(1);
    expect(cb.events.filter(event => event.type === 'goal_end')).toHaveLength(1);
    expect(cb.events.find(event => event.type === 'goal_end')).toMatchObject({status: 'complete', cycles: 2});
    // Cumulative mutations (1 + 1) and terminal task counts in the goal evidence.
    expect(result.evidence).toMatchObject({mutationCount: 2, taskProgress: {total: 7, pending: 0, inProgress: 0, completed: 7}, validationOutcome: 'passed'});
    expect(cb.messages.some(m => m.role === 'system' && /Continuing unfinished goal — cycle 2/.test(m.text))).toBe(true);
    expect(cb.messages.some(m => /Press R/.test(m.text))).toBe(false);
  });

  it('carries stale validation across the boundary: the next turn cannot complete until fresh validation runs', async () => {
    const {runAgentGoal} = await loadStreaming({
      modelHandle,
      availableTools: tools,
      callStepEnds: [Array.from({length: 64}, (_, stepNumber) => ({stepNumber, text: '', toolCalls: [{id: `c${stepNumber}`}], response: {messages: []}})), []],
      callStreams: [
        [
          {type: 'tool-call', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}},
          {type: 'tool-result', toolCallId: 't1', toolName: 'writeTasks', input: {tasks: []}, output: {ok: true, taskCount: 2, counts: {pending: 0, in_progress: 0, completed: 2}, summary: 'x'}},
          // Red (P4): failing repro on the unpatched state, before the edit.
          {type: 'tool-call', toolCallId: 'r1', toolName: 'shell', input: {command: 'npm test'}},
          {type: 'tool-result', toolCallId: 'r1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: false, code: 1, validationSummary: {kind: 'test', status: 'failed', summaryText: '1 failing', failedFiles: [], failedTests: ['suite'], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'tool-call', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts', edits: []}},
          {type: 'tool-result', toolCallId: 'e1', toolName: 'editFile', input: {path: 'a.ts'}, output: {ok: true}},
          {type: 'text-delta', text: 'Next unfinished action: validate.'},
          {type: 'finish', finishReason: 'tool-calls'},
        ],
        // Cycle 2 tries to stop with tasks done but no fresh validation — the
        // carried stale/absent evidence must reject it and continue once more.
        [{type: 'text-delta', text: 'Tasks are done; stopping here.'}, {type: 'finish', finishReason: 'stop'}],
        // Cycle 3: validation lands and the red→green pair completes (P4).
        [
          {type: 'tool-call', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}},
          {type: 'tool-result', toolCallId: 'v1', toolName: 'shell', input: {command: 'npm test'}, output: {ok: true, code: 0, validationSummary: {kind: 'test', status: 'passed', summaryText: 'ok', failedFiles: [], failedTests: [], diagnostics: [], rawOutputTruncated: false}}},
          {type: 'text-delta', text: 'Validation passes after the edits.'},
          {type: 'finish', finishReason: 'stop'},
        ],
      ],
    });
    const cb = makeCallbacks();
    const result = await runAgentGoal({request: 'fix the roadmap feature', contextFiles: [], callbacks: cb});
    // Cycle 2's voluntary stop ("tasks done, no validation") is rejected by the
    // carried evidence; the turn continues in-budget with a goal slice that
    // runs the fresh validation, so the goal still completes in 2 physical turns.
    expect(result).toMatchObject({status: 'complete', stopReason: 'completed', cycles: 2});
    expect(mocks.streamedMessages).toHaveLength(3);
    expect(JSON.stringify(mocks.streamedMessages[2])).toMatch(/Continue the active goal/);
    expect(result.evidence).toMatchObject({mutationCount: 1, validationOutcome: 'passed'});
  });
});

describe('configured output envelope', () => {
  it.each([4096, 16384, 32768])('transmits the reserved %i output tokens', async maxOutputTokens => {
    const {runAgentTurn} = await loadStreaming({modelHandle: {model: {modelId: 'test'},
      config: {providerName: 'test', baseURL: 'http://x', modelName: 'm', cacheKey: 'k', capabilities: {}, contextWindowTokens: 65536, maxOutputTokens}},
      streamParts: [{type: 'text-delta', text: 'A complete answer.'}, {type: 'finish', finishReason: 'stop'}],
      responseMessages: [{role: 'assistant', content: 'A complete answer.'}]});
    await runAgentTurn('hello', undefined, [], makeCallbacks());
    expect(mocks.agentOptions[0].maxOutputTokens).toBe(maxOutputTokens);
  });
});
