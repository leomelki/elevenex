import { z } from 'zod';
import type { FileChooser } from 'patchright-core';
import { uploadStart, uploadChunk, uploadFinish } from './validation.js';

const target = z.object({
  tabId: z.string().uuid(), requestId: z.string().uuid(),
  generation: z.number().int().positive().safe(),
  origin: z.string().max(2048).refine(value => {
    try { return /^https?:\/\//.test(value) && new URL(value).origin === value; }
    catch { return false; }
  }),
}).strict();

export const chooserRequest = z.union([
  target.extend({ part: z.object({ kind: z.literal('check') }).strict() }),
  target.extend({
    token: z.string().uuid(),
    part: z.union([
      z.object({ kind: z.literal('verify') }).strict(),
      uploadStart.refine(({ files }) => files.every(({ name }) => name.trim() && !/[:\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(name))),
      uploadChunk, uploadFinish,
    ]),
  }),
]);
export type ChooserRequest = z.infer<typeof chooserRequest>;

export interface ChooserReview {
  readonly viewer: symbol;
  readonly token: string;
  readonly current: () => boolean;
}

/** Patchright creates the chooser handle in its private utility world. Check the
 * actual requesting frame and the live node, never a selector or a page title.
 * location.origin alone would also match an opaque sandboxed document. */
export async function checkRequester(chooser: FileChooser, address: string, origin: string): Promise<void> {
  const page = chooser.page(), element = chooser.element(), url = new URL(address);
  if (page.url() !== address || url.origin !== origin || url.username || url.password ||
      await element.ownerFrame() !== page.mainFrame() ||
      !await element.evaluate((input, expected) =>
        window === window.top && window.origin === expected.origin && location.href === expected.address &&
        input instanceof HTMLInputElement && input.ownerDocument === document && input.isConnected &&
        input.type === 'file' && !input.disabled && !input.webkitdirectory && input.multiple === expected.multiple,
      { address, origin, multiple: chooser.isMultiple() }, undefined, true)) {
    throw new Error('File request changed');
  }
}
