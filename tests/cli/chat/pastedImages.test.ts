import {expect, it} from 'vitest';
import {createPastedImages} from '../../../src/cli/chat/pastedImages.js';
import {prepareUserInput} from '../../../src/cli/chat/userInput.js';
import type {HazeSettings} from '../../../src/config/settings.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const settings = {
  provider: 'cloud',
  model: 'gpt-4o',
  providers: [{name: 'cloud', url: 'https://x/v1', models: ['gpt-4o', 'text-only-7b']}],
} as HazeSettings;

it('numbers pasted images per screen and leaves non-image pastes alone', async () => {
  const pasted = createPastedImages();
  expect(await pasted.onImagePaste('fix the login bug')).toBeUndefined();
  expect(await pasted.onImagePaste(PNG_B64)).toBe('[Image #1]');
  expect(await pasted.onImagePaste(PNG_B64)).toBe('[Image #2]');
  expect(pasted.lookup(1)?.label).toBe('[Image #1]');
  expect(pasted.lookup(3)).toBeUndefined();
});

it('resolves [Image #N] placeholders into attachments at submit and keeps them as model-visible references', async () => {
  const pasted = createPastedImages();
  await pasted.onImagePaste(PNG_B64);
  await pasted.onImagePaste(PNG_B64);
  const prepared = await prepareUserInput('[Image #1] what changed in [Image #2]?', settings, pasted.lookup);
  expect(prepared?.options.attachments?.map(attachment => attachment.label)).toEqual(['[Image #1]', '[Image #2]']);
  expect(prepared?.value).toBe('[Image #1] what changed in [Image #2]?');
  expect(prepared?.displayValue).toBe('[Image #1] what changed in [Image #2]?\n🖼 [Image #1] (70 B)\n🖼 [Image #2] (70 B)');

  const onlyImages = await prepareUserInput('  [Image #1] ', settings, pasted.lookup);
  expect(onlyImages?.value).toBe('See the attached image.');

  // A placeholder that was never pasted (history recall, hand-typed) stays literal text.
  expect(await prepareUserInput('[Image #9] hi', settings, pasted.lookup)).toMatchObject({value: '[Image #9] hi', options: {}});
});

it('sends pasted images to any model and applies the per-message cap', async () => {
  const pasted = createPastedImages();
  for (let index = 0; index < 5; index++) await pasted.onImagePaste(PNG_B64);
  // No capability gate: an unknown text-only model still receives the image (the provider reports its own error).
  const unflagged = await prepareUserInput('[Image #1]', {...settings, model: 'text-only-7b'} as HazeSettings, pasted.lookup);
  expect(unflagged?.options.attachments).toHaveLength(1);

  const tooMany = await prepareUserInput('[Image #1] [Image #2] [Image #3] [Image #4] [Image #5]', settings, pasted.lookup);
  expect(tooMany?.error).toBe('Too many image attachments: at most 4 per message.');
  const four = await prepareUserInput('[Image #1] [Image #2] [Image #3] [Image #4]', settings, pasted.lookup);
  expect(four?.options.attachments).toHaveLength(4);
});
