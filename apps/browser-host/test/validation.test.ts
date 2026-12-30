import { jest, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from './jest.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { viewerInput, viewerCommand, viewerTransfer } from '../src/chrome/validation.js';

it('confines recovery to an explicit tab without accepting native transport parameters', () => {
  const tabId = '11111111-1111-4111-8111-111111111111';
  expect(viewerCommand.safeParse({ kind: 'recover', tabId }).success).toBe(true);
  expect(viewerCommand.safeParse({ kind: 'recover', tabId: 'missing' }).success).toBe(false);
  expect(viewerCommand.safeParse({ kind: 'recover', tabId, method: 'Runtime.evaluate' }).success).toBe(false);
});

it('accepts forward navigation only for a valid tab with no extra fields', () => {
  const tabId = '11111111-1111-4111-8111-111111111111';
  expect(viewerCommand.safeParse({ kind: 'forward', tabId }).success).toBe(true);
  expect(viewerCommand.safeParse({ kind: 'forward', tabId: 'missing' }).success).toBe(false);
  expect(viewerCommand.safeParse({ kind: 'forward', tabId, url: 'https://example.com' }).success).toBe(false);
});

it('satisfies the same human input protocol cases as Electron', async () => {
  const cases: { valid: boolean; input: unknown }[] = JSON.parse(await readFile(join(__dirname, '../../../../test/fixtures/task-browser-input.json'), 'utf8'));
  // The host has no pointer lock.
  const locked = (input: unknown) => /pointer-(relative|unlock)/.test(JSON.stringify(input));
  for (const { valid, input } of cases) expect(viewerInput.safeParse(input).success).toBe(valid && !locked(input));
});

it('validates bounded stable tab moves without accepting a replacement tab set', () => {
  const tabId = '11111111-1111-4111-8111-111111111111';
  for (const beforeTabId of [null, tabId]) expect(viewerCommand.safeParse({ kind: 'move-tab', tabId, beforeTabId }).success).toBe(true);
  for (const beforeTabId of [undefined, 0, 'missing', [], {}]) expect(viewerCommand.safeParse({ kind: 'move-tab', tabId, beforeTabId }).success).toBe(false);
  expect(viewerCommand.safeParse({ kind: 'move-tab', tabId, beforeTabId: null, tabs: [] }).success).toBe(false);
});

it('confines file transfer requests to viewer IDs, finite chunks and basename metadata', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const message = { tabId: id, requestId: id, transfer: { kind: 'upload-start', files: [{ name: 'image.png', size: 1024 }] } };
  expect(viewerTransfer.safeParse(message).success).toBe(true);
  for (const name of ['../secret', '/tmp/secret', '..', 'bad\\name']) expect(viewerTransfer.safeParse({ ...message, transfer: { ...message.transfer, files: [{ name, size: 1 }] } }).success).toBe(false);
  expect(viewerTransfer.safeParse({ ...message, hostPath: '/tmp/file' }).success).toBe(false);
  expect(viewerTransfer.safeParse({ tabId: id, requestId: id, transfer: { kind: 'upload-chunk', index: 0, offset: 0, data: 'a'.repeat(65537) } }).success).toBe(false);
  expect(viewerInput.safeParse({ kind: 'pointer-relative', deltaX: Infinity, deltaY: 0, buttons: 0, modifiers: 0 }).success).toBe(false);
});
