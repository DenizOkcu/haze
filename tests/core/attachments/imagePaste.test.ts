import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import fs from '../../fsExtra.js';
import os from 'node:os';
import path from 'node:path';
import {
  imagePlaceholder,
  imagePlaceholderIndexes,
  resolvePastedImages,
  sniffImageMediaType,
  textWithoutImagePlaceholders,
} from '../../../src/core/attachments/imagePaste.js';
import {IMAGE_ATTACHMENT_BYTES} from '../../../src/core/limits.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]).toString('base64');
const TEXT_B64 = Buffer.from('just some plain text, not an image at all').toString('base64');

describe('pasted images (F03)', () => {
  let workspace: string;
  let originalCwd: string;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'haze-paste-test-'));
    originalCwd = process.cwd();
    process.chdir(workspace);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.remove(workspace);
  });

  describe('placeholders', () => {
    it('formats, finds and strips [Image #N] placeholders', () => {
      expect(imagePlaceholder(3)).toBe('[Image #3]');
      expect(imagePlaceholderIndexes('see [Image #1] vs [Image #2], not [Image] or [Image #x]')).toEqual([1, 2]);
      expect(textWithoutImagePlaceholders('[Image #1]  what is this? [Image #2]')).toBe('what is this?');
      expect(textWithoutImagePlaceholders('   [Image #1] ')).toBe('');
    });
  });

  describe('sniffImageMediaType', () => {
    it('recognises png/jpeg/gif/webp signatures only', () => {
      expect(sniffImageMediaType(new Uint8Array(Buffer.from(PNG_B64, 'base64')))).toBe('image/png');
      expect(sniffImageMediaType(new Uint8Array([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('image/jpeg');
      expect(sniffImageMediaType(new Uint8Array(Buffer.from('GIF89a' + '\0'.repeat(10), 'latin1')))).toBe('image/gif');
      expect(sniffImageMediaType(new Uint8Array(Buffer.from('RIFF' + '\0\0\0\0' + 'WEBP' + '\0\0\0\0', 'latin1')))).toBe('image/webp');
      expect(sniffImageMediaType(new Uint8Array(Buffer.from(TEXT_B64, 'base64')))).toBeUndefined();
      expect(sniffImageMediaType(new Uint8Array([0x89, 0x50]))).toBeUndefined();
    });
  });

  describe('resolvePastedImages', () => {
    it('decodes a base64 image payload, with or without RS wrappers and line wrapping', async () => {
      const plain = await resolvePastedImages(PNG_B64);
      expect(plain).toHaveLength(1);
      expect(plain![0]!.mediaType).toBe('image/png');
      expect(plain![0]!.fileName).toBe('pasted-image.png');
      expect(plain![0]!.absolutePath).toBeUndefined();
      expect(Buffer.from(plain![0]!.data).equals(Buffer.from(PNG_B64, 'base64'))).toBe(true);

      const wrapped = await resolvePastedImages(`\x1E${JPEG_B64.slice(0, 10)}\n${JPEG_B64.slice(10)}\x1E`);
      expect(wrapped![0]!.mediaType).toBe('image/jpeg');
      expect(wrapped![0]!.fileName).toBe('pasted-image.jpg');
    });

    it('leaves ordinary text, non-image base64 and oversized payloads alone', async () => {
      expect(await resolvePastedImages('fix the login bug')).toBeUndefined();
      expect(await resolvePastedImages(TEXT_B64)).toBeUndefined();
      expect(await resolvePastedImages(PNG_B64.slice(0, 20))).toBeUndefined();
      expect(await resolvePastedImages(PNG_B64 + 'A'.repeat(IMAGE_ATTACHMENT_BYTES * 6))).toBeUndefined();
      const oversized = Buffer.alloc(IMAGE_ATTACHMENT_BYTES + 1, 1);
      oversized.set(Buffer.from(PNG_B64, 'base64'));
      await expect(resolvePastedImages(oversized.toString('base64'))).rejects.toThrow('Image too large');
      expect(await resolvePastedImages('   ')).toBeUndefined();
    });

    it('attaches pasted image file paths (absolute, workspace-relative, file:// URL, escaped spaces)', async () => {
      const absolute = path.join(workspace, 'shot.png');
      const nested = path.join(workspace, 'my dir', 'screen 2026.png');
      await fs.outputFile(absolute, Buffer.from(PNG_B64, 'base64'));
      await fs.outputFile(nested, Buffer.from(PNG_B64, 'base64'));
      const realAbsolute = await fs.realpath(absolute);
      expect((await resolvePastedImages(absolute))![0]!.absolutePath).toBe(realAbsolute);
      expect((await resolvePastedImages('shot.png'))![0]!.displayPath).toBe('shot.png');
      expect((await resolvePastedImages('my\\ dir/screen\\ 2026.png'))![0]!.absolutePath).toBe(await fs.realpath(nested));
      expect((await resolvePastedImages(`file://${absolute.split('/').map(encodeURIComponent).join('/')}`))![0]!.absolutePath).toBe(realAbsolute);
      const many = await resolvePastedImages([absolute, nested].join('\n'));
      expect(many!.map(attachment => attachment.fileName)).toEqual(['shot.png', 'screen 2026.png']);
    });

    it('keeps a paste as text unless every line is an existing image file', async () => {
      await fs.outputFile(path.join(workspace, 'a.png'), Buffer.from(PNG_B64, 'base64'));
      await fs.outputFile(path.join(workspace, 'notes.txt'), 'x');
      await fs.mkdir(path.join(workspace, 'dir.png'));
      expect(await resolvePastedImages('a.png')).toHaveLength(1);
      for (const text of ['a.png\nnotes.txt', 'missing.png', 'notes.txt', 'dir.png', 'look at a.png please', 'file://%^/bad.png']) {
        expect(await resolvePastedImages(text), text).toBeUndefined();
      }
    });

    it('rejects an oversized pasted image file with the limit named', async () => {
      const big = path.join(workspace, 'big.jpg');
      await fs.outputFile(big, Buffer.alloc(IMAGE_ATTACHMENT_BYTES + 1));
      await expect(resolvePastedImages(big)).rejects.toThrow('Image too large');
    });
  });
});
