import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {generateText, type ToolSet} from 'ai';
import type {LanguageModelV3} from '@ai-sdk/provider';
import {toolsContextFor} from '../../src/llm/tools/toolContext.js';
import {createImageGenerationTool} from '../../src/llm/tools/imageGenerationTool.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const settings = {providers: [{name: 'test', url: 'https://example.com/v1', models: ['image-model'], key: 'test-key'}]};

describe('image generation tool', () => {
  let cwd: string;
  let dir: string;
  beforeEach(async () => {
    cwd = process.cwd();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haze-image-'));
    process.chdir(dir);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    process.chdir(cwd);
    await fs.rm(dir, {recursive: true, force: true});
  });
  it('sends the current model and saves a PNG without overwriting', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({data: [{b64_json: png.toString('base64')}]})));
    vi.stubGlobal('fetch', fetchMock);
    const tools: ToolSet = {generateImage: createImageGenerationTool(settings, 'test:image-model')};
    const result = await tools.generateImage.execute!({prompt: 'coffee', path: 'coffee.png'}, {toolCallId: '1', messages: []});
    expect(result).toMatchObject({ok: true, path: 'coffee.png'});
    expect(await fs.readFile('coffee.png')).toEqual(png);
    expect(fetchMock.mock.calls[0][0]).toBe('https://example.com/v1/images/generations');
    const again = await tools.generateImage.execute!({prompt: 'coffee', path: 'coffee.png'}, {toolCallId: '2', messages: []});
    expect(again).toMatchObject({ok: false});
    expect(await fs.readFile('coffee.png')).toEqual(png);
  });
  it.each([
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/images/generations', 'gpt-image-2.6-flare'],
    ['https://openrouter.ai/api/v1', 'https://openrouter.ai/api/v1/images', 'openai/gpt-image-2'],
    ['https://api.x.ai/v1', 'https://api.x.ai/v1/images/generations', 'grok-imagine-image-2.0'],
    ['https://api.together.ai/v1', 'https://api.together.ai/v1/images/generations', 'black-forest-labs/FLUX.2-pro'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/interactions', 'gemini-nano-banana-2.1'],
  ])('uses the image preset for %s without changing provider', async (url, endpoint, model) => {
    const google = url.includes('googleapis.com');
    const payload = google ? {steps: [{type: 'model_output', content: [{type: 'image', data: png.toString('base64')}]}]} : {data: [{b64_json: png.toString('base64')}]};
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => new Response(JSON.stringify(payload)));
    vi.stubGlobal('fetch', fetchMock);
    const providerSettings = {providers: [{name: 'renamed', url, models: ['chat'], key: 'test-key'}]};
    const tools: ToolSet = {generateImage: createImageGenerationTool(providerSettings, 'renamed:chat')};
    expect(await tools.generateImage.execute!({prompt: 'coffee', path: 'coffee.png'}, {toolCallId: '1', messages: []})).toMatchObject({ok: true});
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(endpoint);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({model});
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject(google ? {'x-goog-api-key': 'test-key'} : {authorization: 'Bearer test-key'});
    expect(await fs.readFile('coffee.png')).toEqual(png);
  });
  it('does not send subscription or native providers to an image endpoint', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const kind of ['chatgpt-codex', 'haze-build'] as const) {
      const tools: ToolSet = {generateImage: createImageGenerationTool({providers: [{name: 'test', url: 'https://api.openai.com/v1', models: ['chat'], kind}]}, 'test:chat')};
      const result = await tools.generateImage.execute!({prompt: 'coffee', path: 'coffee.png'}, {toolCallId: kind, messages: []});
      expect(result).toMatchObject({ok: false, ...(kind === 'chatgpt-codex' ? {error: expect.stringContaining('API billing is separate')} : {})});
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('executes through the AI SDK with the shared turn context', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({data: [{b64_json: png.toString('base64')}]}))));
    const tools = {generateImage: createImageGenerationTool(settings, 'test:image-model')};
    const context = {};
    const model: LanguageModelV3 = {
      specificationVersion: 'v3', provider: 'test', modelId: 'test', supportedUrls: {},
      doGenerate: async () => ({
        content: [{type: 'tool-call', toolCallId: '1', toolName: 'generateImage', input: JSON.stringify({prompt: 'coffee', path: 'coffee.png'})}],
        finishReason: {unified: 'tool-calls', raw: 'tool-calls'},
        usage: {inputTokens: {total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0}, outputTokens: {total: 1, text: 1, reasoning: 0}}, warnings: [],
      }),
      doStream: async () => { throw new Error('not used'); },
    };
    const result = await generateText({model, tools, toolsContext: toolsContextFor(tools, context), prompt: 'generate an image'});
    expect(result.toolResults[0]?.output).toMatchObject({ok: true, path: 'coffee.png'});
    expect(await fs.readFile('coffee.png')).toEqual(png);
    expect(context).toMatchObject({mutationEpoch: 1});
  });
  it('reports unsupported providers and rejects paths outside the workspace', async () => {
    const tools: ToolSet = {generateImage: createImageGenerationTool(settings, 'test:image-model')};
    const response = await tools.generateImage.execute!({prompt: 'coffee', path: '../coffee.png'}, {toolCallId: '1', messages: []});
    expect(response).toMatchObject({ok: false});
    const unsupported: ToolSet = {generateImage: createImageGenerationTool(settings, 'missing:model')};
    expect(await unsupported.generateImage.execute!({prompt: 'coffee', path: 'coffee.png'}, {toolCallId: '2', messages: []})).toMatchObject({ok: false});
  });
});
