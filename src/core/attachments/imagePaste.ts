import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {IMAGE_ATTACHMENT_BYTES, IMAGE_ATTACHMENTS_PER_MESSAGE} from '../limits.js';
import {formatBytes} from '../../utils/format.js';
import {IMAGE_MEDIA_TYPES, imageAttachmentFromBytes, imageAttachmentFromFile, type ImageAttachment} from './imageAttachments.js';
import {workspaceRoot} from '../../utils/path.js';

/**
 * Pasted images (F03): recognise an image arriving through the terminal's
 * bracketed paste and give it a `[Image #N]` placeholder in the prompt.
 *
 * Two paste shapes are recognised, and only when the whole paste is one of
 * them — anything else stays ordinary text:
 *
 * - A base64 image payload. Terminals that forward clipboard image bytes send
 *   them as base64 inside the paste (some wrap it in `RS` control bytes and
 *   some line-wrap it). The decoded bytes must carry a known image signature.
 * - One or more existing image file paths (what macOS Finder / Linux file
 *   managers place on the clipboard), optionally as `file://` URLs.
 *
 * Placeholders stay in the prompt text as model-visible references; the
 * matching attachments are supplied by the caller at submit time.
 */

const PLACEHOLDER_SOURCE = '\\[Image #(\\d+)\\]';

/** The placeholder shown in the input and the transcript for the N-th pasted image. */
export function imagePlaceholder(index: number): string {
  return `[Image #${index}]`;
}

/** Indexes of every `[Image #N]` placeholder in the text, in order of appearance. */
export function imagePlaceholderIndexes(text: string): number[] {
  return [...text.matchAll(new RegExp(PLACEHOLDER_SOURCE, 'g'))].map(match => Number(match[1]));
}

/** The text without its placeholders; empty when nothing else remains. */
export function textWithoutImagePlaceholders(text: string): string {
  return text.replace(new RegExp(PLACEHOLDER_SOURCE, 'g'), '').trim();
}

const IMAGE_SIGNATURES: readonly {mediaType: string; matches: (bytes: Uint8Array) => boolean}[] = [
  {mediaType: 'image/png', matches: bytes => ascii(bytes, 0, '\x89PNG')},
  {mediaType: 'image/jpeg', matches: bytes => ascii(bytes, 0, '\xff\xd8\xff')},
  {mediaType: 'image/gif', matches: bytes => ascii(bytes, 0, 'GIF8')},
  {mediaType: 'image/webp', matches: bytes => ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')},
];

function ascii(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/** Media type from the leading bytes of a png/jpeg/gif/webp image; undefined for anything else. */
export function sniffImageMediaType(data: Uint8Array): string | undefined {
  if (data.byteLength < 12) return undefined;
  return IMAGE_SIGNATURES.find(signature => signature.matches(data))?.mediaType;
}

function extensionFor(mediaType: string): string {
  return mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
}

/** Base64 payload bound: anything longer than this cannot be a permitted image anyway. */
const MAX_BASE64_CHARS = Math.ceil(IMAGE_ATTACHMENT_BYTES / 3) * 4;

function pastedBase64Image(text: string): ImageAttachment | undefined {
  // `RS` wrappers and line wrapping are transport, not payload.
  const compact = text.replaceAll('\u001e', '').replace(/\s+/g, '');
  if (compact.length < 24 || compact.length % 4 !== 0 || compact.length > MAX_BASE64_CHARS * 4) return undefined;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return undefined;
  const data = new Uint8Array(Buffer.from(compact, 'base64'));
  const mediaType = sniffImageMediaType(data);
  if (!mediaType) return undefined;
  if (data.byteLength > IMAGE_ATTACHMENT_BYTES) {
    throw new Error(`Image too large: the pasted image is ${formatBytes(data.byteLength)}; the attachment limit is ${formatBytes(IMAGE_ATTACHMENT_BYTES)} per image.`);
  }
  return imageAttachmentFromBytes({data, mediaType, fileName: `pasted-image.${extensionFor(mediaType)}`});
}

/** Turn one pasted line into a host path when it is shaped like an allowlisted image path. */
function pastedImagePath(line: string): string | undefined {
  let candidate = line.replace(/\\(.)/g, '$1').trim();
  if (candidate.startsWith('file://')) {
    try {
      candidate = decodeURIComponent(new URL(candidate).pathname);
    } catch {
      return undefined;
    }
  }
  if (IMAGE_MEDIA_TYPES[path.extname(candidate).toLowerCase()] === undefined) return undefined;
  if (candidate === '~' || candidate.startsWith('~/')) return path.join(os.homedir(), candidate.slice(1));
  return path.resolve(workspaceRoot(), candidate);
}

async function pastedPathImages(text: string): Promise<ImageAttachment[] | undefined> {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > IMAGE_ATTACHMENTS_PER_MESSAGE) return undefined;
  const attachments: ImageAttachment[] = [];
  for (const line of lines) {
    const absolutePath = pastedImagePath(line);
    if (!absolutePath) return undefined; // Some line is not an image path: the whole paste stays text.
    let stats;
    try {
      stats = await fs.stat(absolutePath);
    } catch {
      return undefined;
    }
    if (!stats.isFile()) return undefined;
    if (stats.size > IMAGE_ATTACHMENT_BYTES) {
      throw new Error(`Image too large: ${line} is ${formatBytes(stats.size)}; the attachment limit is ${formatBytes(IMAGE_ATTACHMENT_BYTES)} per image.`);
    }
    const realPath = await fs.realpath(absolutePath);
    attachments.push(await imageAttachmentFromFile(realPath, IMAGE_MEDIA_TYPES[path.extname(realPath).toLowerCase()] ?? 'image/png'));
  }
  return attachments;
}

/**
 * Resolve a pasted string into image attachments. Returns undefined when the
 * paste is not an image paste (the caller inserts it as text); throws for an
 * image paste that violates the size limit.
 */
export async function resolvePastedImages(text: string): Promise<ImageAttachment[] | undefined> {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const encoded = pastedBase64Image(trimmed);
  if (encoded) return [encoded];
  return pastedPathImages(trimmed);
}
