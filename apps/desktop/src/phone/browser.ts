import { flag, integer, keys, object, text } from '../backend-client/terminal-validation';
import { remoteBrowserState } from '../browser/remote-state';
import { command, streamInput } from '../browser/validation';
import { invalid } from './errors';
import { uuid } from './routes';
import { chooserReply, chooserRequest, type ChooserReceipt } from './chooser';

/** A phone viewer is never a desktop authenticator or a native file picker. */
export function browserState(value: unknown, scope: string, task: number) {
  const state = remoteBrowserState(value, scope, task);
  // A picked snapshot is broadcast state, with no identity tying it to this viewer's input.
  // Mirror the native projection even for passive reads and unsolicited updates.
  const { scopeId, taskId, revision, privacy, active, ports, videoStream } = state;
  return {
    scopeId, taskId, revision, privacy, active, ports, videoStream,
    ...(object(value)['phoneChooser'] === 1 ? { phoneChooser: 1 } : {}),
    picking: state.picking || !!state.picked, picked: null,
    attention: state.attention && { message: state.attention.message },
    tabs: state.tabs.map(({ id, url, title, driver, agentSessionId, generation, displayEpoch, loading, ready,
      canGoBack, canGoForward, error, waiting, workflows }) => ({
      id, url, title, driver, agentSessionId, generation, displayEpoch, loading, ready, canGoBack, canGoForward, error,
      waiting, workflows,
    })),
    agentRequests: state.agentRequests?.map(({ id, tabId, sessionId, message, kind, status }) =>
      ({ id, tabId, sessionId, message, kind, status })),
  };
}

function viewerBody(method: string, value: unknown): unknown {
  if (method === 'state' && value === undefined) return undefined;
  if (method === 'cancel') return integer(value, 1);
  if (method === 'command') {
    const action = command(value);
    if (action.kind === 'outside' || action.kind === 'choose-files' || action.kind === 'save-download' ||
        action.kind === 'agent-request-pick' || action.kind === 'pick' && (action.enabled || action.visual !== undefined) ||
        action.kind === 'new-tab' && action.location !== undefined ||
        action.kind === 'theme' && typeof action.theme !== 'string') invalid();
    if ('tabId' in action) uuid(action.tabId);
    if ('requestId' in action) uuid(action.requestId);
    if (action.kind === 'move-tab' && action.beforeTabId !== null) uuid(action.beforeTabId);
    return action;
  }
  const body = object(value);
  if (method === 'layout') {
    keys(body, ['tabId', 'detached', 'width', 'height', 'visible', 'interactive', 'pixelRatio', 'colorScheme', 'sequence']);
    if (body['tabId'] !== undefined) uuid(body['tabId']);
    if (body['detached'] !== undefined) { uuid(body['tabId']); flag(body['detached']); }
    integer(body['width'], 100, 2560); integer(body['height'], 100, 1600);
    flag(body['visible']); flag(body['interactive']); integer(body['sequence']);
    const ratio = body['pixelRatio'], theme = body['colorScheme'];
    if (typeof ratio !== 'number' || ratio < 1 || ratio > 2 || theme !== undefined && theme !== 'dark' && theme !== 'light') invalid();
    return body;
  }
  const tabId = uuid(body['tabId']);
  if (method === 'input') {
    keys(body, ['tabId', 'generation', 'input']);
    return { tabId, generation: integer(body['generation'], 1), input: streamInput(body['input']) };
  }
  if (method === 'frame') {
    keys(body, ['tabId', 'after']);
    return { tabId, after: integer(body['after']) };
  }
  if (method === 'video') {
    keys(body, ['tabId', 'subscription', 'action', 'sequence', 'maxInFlight', 'oneWay']);
    uuid(body['subscription']); integer(body['sequence']);
    if (body['maxInFlight'] !== undefined) integer(body['maxInFlight'], 3, 8);
    if (body['oneWay'] !== undefined && body['oneWay'] !== true ||
        body['action'] !== 'start' && body['action'] !== 'ack' && body['action'] !== 'stop') invalid();
    return body;
  }
  return invalid();
}

function picture(bytes: Buffer): number | { tab: string; subscription: string } {
  const length = bytes.readUInt32BE();
  if (length > 1024 || length + 4 >= bytes.length || bytes.length - length - 4 > 3_000_000) invalid();
  const header = object(JSON.parse(bytes.toString('utf8', 4, length + 4)));
  integer(header['sequence'], 1);
  integer(header['width'], 1, 2560); integer(header['height'], 1, 1600);
  if (header['displayEpoch'] !== undefined) integer(header['displayEpoch'], 1);
  if (header['event'] === 'video') {
    keys(header, ['event', 'tabId', 'subscription', 'sequence', 'width', 'height', 'displayEpoch', 'video']);
    const video = object(header['video']);
    keys(video, ['epoch', 'timestamp', 'codec', 'key']);
    uuid(video['epoch']); integer(video['timestamp']); flag(video['key']);
    if (video['codec'] !== 'avc1.42E02A') invalid();
    return { tab: uuid(header['tabId']), subscription: uuid(header['subscription']) };
  }
  keys(header, ['id', 'sequence', 'width', 'height', 'displayEpoch']);
  return integer(header['id'], 1);
}

/** Correlate state, pictures and receipts without storing page content or input. */
export class BrowserViewer {
  private last = 0;
  private readonly pending = new Map<number, string | ChooserReceipt>();
  private readonly videos = new Map<string, { subscription: string; id: number }>();

  constructor(private readonly scope: string, private readonly task: number) {}

  request(message: Record<string, unknown>): string {
    keys(message, ['id', 'method', 'body']);
    const id = integer(message['id'], this.last + 1), method = text(message['method'], 16);
    const body = method === 'chooser' ? message['body'] : viewerBody(method, message['body']);
    const expected = method === 'chooser' ? chooserRequest(body) : method;
    this.last = id;
    if (method === 'cancel' && typeof body === 'number' && this.pending.get(body) === 'frame') this.pending.delete(body);
    if (this.pending.size >= 32) invalid();
    if (method === 'video') {
      const order = object(body), tab = uuid(order['tabId']), subscription = uuid(order['subscription']);
      if (order['action'] === 'start') {
        if (this.videos.size >= 12 && !this.videos.has(tab)) invalid();
        this.videos.set(tab, { subscription, id });
      } else if (order['action'] === 'stop' && this.videos.get(tab)?.subscription === subscription) {
        this.videos.delete(tab);
      }
    }
    if (method !== 'video' || !object(body)['oneWay']) this.pending.set(id, expected);
    return JSON.stringify({ id, method, body });
  }

  response(bytes: Buffer, binary: boolean): Buffer | string | undefined {
    if (binary) {
      const id = picture(bytes);
      // Cancelled reads and the previous video for a tab may still arrive.
      if (typeof id !== 'number') return this.videos.get(id.tab)?.subscription === id.subscription ? bytes : undefined;
      if (this.pending.get(id) !== 'frame') return undefined;
      this.pending.delete(id);
      return bytes;
    }
    if (bytes.length > 512 * 1024) invalid();
    const message = object(JSON.parse(bytes.toString('utf8')));
    const state = (value: unknown) => browserState(value, this.scope, this.task);
    if (message['event'] === 'state') return JSON.stringify({ event: 'state', state: state(message['state']) });
    if (message['event'] === 'video-ended') {
      const subscription = uuid(message['subscription']);
      for (const [tab, stream] of this.videos) if (stream.subscription === subscription) {
        this.videos.delete(tab);
        return JSON.stringify({ event: 'video-ended', subscription });
      }
      return undefined;
    }
    const id = integer(message['id'], 1), method = this.pending.get(id);
    if (message['failed'] === true) {
      for (const [tab, stream] of this.videos) if (stream.id === id) this.videos.delete(tab);
    }
    if (!method) return undefined;
    this.pending.delete(id);
    if (message['failed'] === true) return JSON.stringify({ id, failed: true });
    const result = message['result'];
    if (typeof method !== 'string') {
      keys(message, ['id', 'result']);
      return JSON.stringify({ id, result: chooserReply(result, method) });
    }
    if (method === 'state' || method === 'command' || method === 'layout') return JSON.stringify({ id, result: state(result) });
    if (method === 'input') {
      const receipt = object(result);
      return JSON.stringify({ id, result: {
        generation: integer(receipt['generation'], 1), revision: integer(receipt['revision']),
        clipboard: receipt['clipboard'] === undefined ? undefined : text(receipt['clipboard'], 65536),
      } });
    }
    if (result !== null) invalid();
    return JSON.stringify({ id, result });
  }
}
