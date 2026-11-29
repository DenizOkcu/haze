import {useRef} from 'react';
import type {HazeSettings} from '../../config/settings.js';
import type {ImageAttachment} from '../../core/attachments/imageAttachments.js';
import {imagePlaceholder, resolvePastedImages} from '../../core/attachments/imagePaste.js';
import type {TurnExecutionOptions} from '../commands/streaming.js';
import {prepareUserInput as prepareUserInputPolicy} from './userInput.js';

/**
 * Pasted images for one chat screen (F03). Each image paste is stored under a
 * running per-screen index and shown as its `[Image #N]` placeholder in the
 * input; the submit path swaps placeholders back for the stored bytes.
 */
export function createPastedImages() {
  let counter = 0;
  const images = new Map<number, ImageAttachment>();

  return {
    /** TextInput paste hook: an image paste becomes one `[Image #N]` per image; anything else is undefined (inserted as text). */
    async onImagePaste(text: string): Promise<string | undefined> {
      let resolved;
      try {
        resolved = await resolvePastedImages(text);
      } catch {
        return undefined; // Limit violations surface through the ordinary submit-time path checks.
      }
      if (!resolved || resolved.length === 0) return undefined;
      return resolved
        .map(attachment => {
          const index = ++counter;
          images.set(index, {...attachment, label: imagePlaceholder(index)});
          return imagePlaceholder(index);
        })
        .join('\n');
    },

    /** The stored attachment for a `[Image #N]` placeholder, if it was pasted in this screen. */
    lookup(index: number): ImageAttachment | undefined {
      return images.get(index);
    },
  };
}

/** Screen-scoped paste registry plus the user-input preparation wrapper that resolves its placeholders. */
export function usePastedImages() {
  const registry = useRef<ReturnType<typeof createPastedImages> | undefined>(undefined);
  if (!registry.current) registry.current = createPastedImages();
  const pasted = registry.current;

  function prepareUserInput(settings: HazeSettings, addSystemMessage: (text: string) => void) {
    return async (value: string): Promise<{value: string; displayValue?: string; options: TurnExecutionOptions} | undefined> => {
      const prepared = await prepareUserInputPolicy(value, settings, index => pasted.lookup(index));
      if (prepared?.error) {
        addSystemMessage(prepared.error);
        return undefined;
      }
      return prepared;
    };
  }

  return {onImagePaste: pasted.onImagePaste, prepareUserInput};
}
