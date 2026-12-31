import {
  isTaskAppId, TASK_APP_PICTURE_BYTES, TASK_TERMINAL_INPUT_BYTES, taskAppShown, taskTerminalFrame,
} from '@elevenex/shared';
import { flag, integer, keys, object, size, terminalsPath, text } from '../backend-client/terminal-validation';
import { BrowserViewer } from './browser';
import { forbidden, invalid } from './errors';
import { decimal, uuid, type Address } from './routes';

export interface Viewer {
  readonly path: string;
  readonly inputLimit: number;
  readonly outputLimit: number;
  request(message: Record<string, unknown>): string;
  response(bytes: Buffer, binary: boolean): Buffer | string | undefined;
}

function terminalInput(message: Record<string, unknown>): string {
  switch (message['type']) {
    case 'drawn':
      keys(message, ['type', 'at']); integer(message['at']);
      break;
    case 'resize':
      keys(message, ['type', 'size']); size(message['size']);
      break;
    case 'focus':
      keys(message, ['type']);
      break;
    case 'input': {
      keys(message, ['type', 'sequence', 'data', 'binary']);
      integer(message['sequence'], 1);
      const data = text(message['data'], TASK_TERMINAL_INPUT_BYTES);
      if (!data || Buffer.byteLength(data) > TASK_TERMINAL_INPUT_BYTES ||
          message['binary'] !== undefined && flag(message['binary']) && /[\u0100-\uffff]/.test(data)) invalid();
      break;
    }
    default: invalid();
  }
  return JSON.stringify(message);
}

function appInput(message: Record<string, unknown>): string {
  if ('seen' in message) {
    keys(message, ['seen']); integer(message['seen'], 0, 0xffff_ffff);
  } else if (message['release'] === true) {
    keys(message, ['release']);
  } else {
    keys(message, ['scene', 'input']); integer(message['scene'], 0, 0xffff_ffff);
    const input = object(message['input']), kind = input['kind'];
    if (kind === 'key') {
      keys(input, ['kind', 'code', 'down', 'letter']); flag(input['down']);
      if (!/^[a-zA-Z0-9]+$/.test(text(input['code'], 32)) ||
          input['letter'] !== undefined && !/^[a-zA-Z0-9]$/.test(text(input['letter'], 1))) invalid();
    } else if (kind === 'text') {
      keys(input, ['kind', 'text']);
      const value = text(input['text'], 1024);
      if (!value || /[\r\n]/.test(value) || value.includes('\0') || Buffer.byteLength(value) > 1024) invalid();
    } else {
      integer(input['x'], 0, 65535); integer(input['y'], 0, 65535);
      if (kind === 'move') keys(input, ['kind', 'x', 'y']);
      else if (kind === 'up' || kind === 'down') {
        keys(input, ['kind', 'x', 'y', 'button']); integer(input['button'], 0, 2);
      } else if (kind === 'wheel') {
        keys(input, ['kind', 'x', 'y', 'deltaX', 'deltaY']);
        integer(input['deltaX'], -4096, 4096); integer(input['deltaY'], -4096, 4096);
      } else invalid();
    }
  }
  return JSON.stringify(message);
}

function terminalView(task: number, terminal: number, query: string): Viewer {
  let after: number | undefined, generation: string | undefined;
  if (query) for (const pair of query.slice(1).split('&')) {
    if (pair.startsWith('after=') && after === undefined) after = decimal(pair.slice(6), 0);
    else if (pair.startsWith('generation=') && !generation) generation = uuid(pair.slice(11));
    else invalid();
  }
  const path = terminalsPath(task, terminal) + '/view?after=' + (after ?? 0) + (generation ? '&generation=' + generation : '');
  return {
    path, inputLimit: 512 * 1024, outputLimit: 5 * 1024 * 1024, request: terminalInput,
    response(bytes, binary) {
      if (!binary || bytes.readUInt32LE() > 2 * 1024 * 1024) invalid();
      const frame = taskTerminalFrame(bytes, data => new TextDecoder('utf-8', { fatal: true }).decode(data));
      if (frame.type === 'row' && (frame.row.taskId !== task || frame.row.id !== terminal)) invalid();
      // Only terminal output is opaque. Re-encode validated metadata so an
      // extra engine field (for instance the owner's ID) cannot reach JS.
      const header = Buffer.from(JSON.stringify('data' in frame ? { ...frame, data: undefined } : frame));
      const length = Buffer.alloc(4);
      length.writeUInt32LE(header.length);
      return Buffer.concat('data' in frame ? [length, header, frame.data] : [length, header]);
    },
  };
}

export function viewer({ path, query }: Address, scope: string): Viewer {
  const terminal = /^\/api\/desktop-workspace\/tasks\/(\d+)\/terminals\/(\d+)\/view$/.exec(path);
  if (terminal) return terminalView(decimal(terminal[1]), decimal(terminal[2]), query);
  if (query) forbidden();
  const app = /^\/api\/desktop-workspace\/tasks\/(\d+)\/apps\/([a-f0-9-]+)\/view$/.exec(path);
  if (app && isTaskAppId(app[2])) return {
    path: '/api/desktop-workspace/tasks/' + decimal(app[1]) + '/apps/' + app[2] + '/view',
    inputLimit: 8 * 1024, outputLimit: TASK_APP_PICTURE_BYTES, request: appInput,
    response(bytes, binary) {
      if (!binary && bytes.length > 16 * 1024) invalid();
      const shown = taskAppShown(binary ? bytes : bytes.toString('utf8'));
      if (shown.type === 'picture') return bytes;
      if (shown.type === 'refused') return JSON.stringify({ refused: shown.why });
      return JSON.stringify({ sight: shown.sight, detail: shown.detail });
    },
  };
  const page = /^\/api\/desktop-browser\/runtime\/tasks\/(\d+)\/stream$/.exec(path);
  if (!page) forbidden();
  const task = decimal(page[1]), browser = new BrowserViewer(scope, task);
  return {
    path: '/api/desktop-browser/runtime/tasks/' + task + '/stream',
    inputLimit: 512 * 1024, outputLimit: 3_100_000,
    request: message => browser.request(message),
    response: (data, binary) => browser.response(data, binary),
  };
}
