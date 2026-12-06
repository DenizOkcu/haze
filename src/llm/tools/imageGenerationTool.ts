import fs from 'node:fs/promises';
import path from 'node:path';
import {tool} from 'ai';
import {z} from 'zod';
import type {HazeSettings} from '../../config/settings.js';
import {providerApiKey, resolveModelSelector} from '../../config/providers.js';
import {assertCredentialedEndpointSecure} from '../../config/endpointSecurity.js';
import {hazeToolContextSchema, runDedupedTool} from './toolContext.js';
import {prepareWorkspaceWritePath} from './workspaceFile.js';
import {structuredToolFailure} from './failures.js';

const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

// Match exact provider endpoints, never names: renamed providers work and custom endpoints
// must not accidentally receive another provider's model or credentials.
function imageRequest(url: string, model: string, prompt: string, key?: string) {
  const base = url.replace(/\/+$/, '');
  const headers: Record<string, string> = {'content-type': 'application/json', ...(key ? {authorization: `Bearer ${key}`} : {})};
  switch (base.toLowerCase()) {
    case 'https://api.openai.com/v1':
      return {endpoint: `${base}/images/generations`, headers, body: {model: 'gpt-image-2.6-flare', prompt, n: 1, output_format: 'png'}};
    case 'https://openrouter.ai/api/v1':
      return {endpoint: `${base}/images`, headers, body: {model: 'openai/gpt-image-2', prompt, n: 1, output_format: 'png', response_format: 'b64_json'}};
    case 'https://api.x.ai/v1':
      return {endpoint: `${base}/images/generations`, headers, body: {model: 'grok-imagine-image-2.0', prompt, n: 1, response_format: 'b64_json'}};
    case 'https://api.together.ai/v1':
      return {endpoint: `${base}/images/generations`, headers, body: {model: 'black-forest-labs/FLUX.2-pro', prompt, n: 1, response_format: 'base64'}};
    case 'https://generativelanguage.googleapis.com/v1beta/openai':
      return {endpoint: 'https://generativelanguage.googleapis.com/v1beta/interactions', headers: {'content-type': 'application/json', 'api-revision': '2026-05-20', ...(key ? {'x-goog-api-key': key} : {})}, body: {model: 'gemini-nano-banana-2.1', input: prompt, response_format: {type: 'image'}}};
    default:
      // Preserve support for explicitly selected image models on custom servers.
      return {endpoint: `${base}/images/generations`, headers, body: {model, prompt, n: 1}};
  }
}

/** Generate a PNG using the current turn's provider, never a provider fallback. */
export function createImageGenerationTool(settings: HazeSettings, selector?: string) {
  return tool({
    description: 'Generate an image with the active provider, using its image model preset when available. Saves a new PNG in the workspace; existing files are never overwritten. Unsupported providers may not offer image generation.',
    contextSchema: hazeToolContextSchema,
    inputSchema: z.object({prompt: z.string().min(1).describe('Description of the image to generate'), path: z.string().describe('New workspace-relative PNG file path')}),
    execute: async ({prompt, path: filePath}, context) => runDedupedTool('generateImage', {prompt, path: filePath}, context, async () => {
      try {
        if (!filePath.toLowerCase().endsWith('.png')) throw new Error('The output path must end in .png.');
        const selection = selector ? resolveModelSelector(settings, selector) : undefined;
        if (!selection || selection.status !== 'found') throw new Error('The current provider and model could not be resolved. Select a provider and model first.');
        const {provider, model} = selection;
        if (provider.kind === 'chatgpt-codex') throw new Error('OpenAI Subscription does not provide a supported Images API endpoint. Select an OpenAI API-key provider to generate images; API billing is separate from your subscription.');
        if (provider.kind === 'haze-build') throw new Error('The current provider does not support the OpenAI-compatible images API. Select a supported provider and model.');
        const key = providerApiKey(settings, provider);
        assertCredentialedEndpointSecure(provider.url, key);
        const target = await prepareWorkspaceWritePath('generateImage', filePath, false, context);
        if (target.scopedStop) return target.scopedStop;
        await target.assertWritableInsideWorkspace();
        try {
          await fs.lstat(target.absolutePath);
          throw new Error('The output path already exists; choose a new PNG path.');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const request = imageRequest(provider.url, model, prompt, key);
        const response = await fetch(request.endpoint, {method: 'POST', redirect: 'error', signal: context.abortSignal, headers: request.headers, body: JSON.stringify(request.body)});
        if (!response.ok) throw new Error(`Image generation failed (HTTP ${response.status}). The active provider or model may not support image generation.`);
        if (!response.body) throw new Error('Image provider returned no response body.');
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) throw new Error('Image provider response exceeds the size limit.');
          chunks.push(chunk);
        }
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = data as {data?: Array<{b64_json?: unknown}>; steps?: Array<{type?: string; content?: Array<{type?: string; data?: unknown}>}>};
        const encoded = result?.data?.[0]?.b64_json ?? result?.steps?.flatMap(step => step.type === 'model_output' ? step.content ?? [] : []).find(part => part.type === 'image')?.data;
        if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Image provider did not return a base64 image.');
        const image = Buffer.from(encoded, 'base64');
        if (!image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('Image provider did not return a PNG image.');
        await target.assertWritableInsideWorkspace();
        await fs.mkdir(path.dirname(target.absolutePath), {recursive: true});
        await target.assertWritableInsideWorkspace();
        await fs.writeFile(target.absolutePath, image, {flag: 'wx'});
        return {ok: true, path: filePath, bytes: image.length, changedPaths: [filePath]};
      } catch (error) {
        return structuredToolFailure('generateImage', error, 'Use a new workspace PNG path and a provider that supports image generation.', filePath);
      }
    }),
  });
}
