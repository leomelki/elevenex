import type { TaskBrowserTab, TaskBrowserWorkflow } from '@elevenex/shared';
import { invalidResponse } from '../../../backend/http/transport';
import { boolean, count, id, list, nullable, object, text, uuid } from '../../../backend/http/workspace-values';
import type { H264Packet } from '../../../media/h264-decoder';
import type { PhoneTarget } from '../../host/phone-engine';
import type { ScreenSize } from '../screen/screen-input';

export type BrowserTab = Pick<TaskBrowserTab, 'id' | 'url' | 'title' | 'driver' | 'agentSessionId' | 'generation' |
  'displayEpoch' | 'loading' | 'ready' | 'canGoBack' | 'canGoForward' | 'error' | 'waiting' | 'workflows'>;

interface Help {
  readonly id: string;
  readonly tabId: string;
  readonly sessionId: number;
  readonly message: string;
  readonly kind: 'action' | 'element';
}

export interface BrowserState extends PhoneTarget {
  readonly revision: number;
  readonly tabs: readonly BrowserTab[];
  readonly active: string | null;
  readonly ports: readonly number[];
  readonly video: boolean;
  readonly phoneChooser: boolean;
  readonly phoneDownload: boolean;
  readonly requests: readonly Help[];
  readonly picking: boolean;
  readonly notice?: string;
}

export function browserAddress(input: string): string | null {
  const value = input.trim();
  if (!value || value.length > 2048 || /[\s\\\p{Cc}]/u.test(value)) return null;
  try {
    const local = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/?#]|$)/i.test(value);
    const bare = !/^[a-z][a-z0-9+.-]*:/i.test(value) || /^[\w.-]+:\d+(?:[/?#]|$)/.test(value);
    if (bare && (value.startsWith('/') || value.startsWith('.') || value.startsWith('?') || value.startsWith('#'))) return null;
    const url = new URL(bare ? (local ? 'http://' : 'https://') + value : value);
    return url.href.length <= 2048 && (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function workflow(value: unknown): TaskBrowserWorkflow {
  const raw = object(value), kind = raw['kind'], identifier = uuid(raw['id']);
  if (kind === 'dialog') {
    const type = raw['type'];
    if (type !== 'alert' && type !== 'confirm' && type !== 'beforeunload' && type !== 'prompt') throw invalidResponse();
    return { kind, id: identifier, type, message: text(raw['message'], 4000), defaultValue: text(raw['defaultValue'], 4096) };
  }
  if (kind === 'upload') return { kind, id: identifier, multiple: boolean(raw['multiple']) };
  const status = raw['status'];
  if (kind === 'download' && (status === 'ready' || status === 'receiving')) return { kind, id: identifier, status, name: text(raw['name'], 200) };
  throw invalidResponse();
}

function tab(value: unknown): BrowserTab {
  const raw = object(value), driver = raw['driver'], url = text(raw['url'], 2048);
  if (driver !== 'you' && driver !== 'agent' && driver !== 'needs') throw invalidResponse();
  if (url && (!/^https?:\/\//i.test(url) || !browserAddress(url))) throw invalidResponse();
  return {
    id: uuid(raw['id']), title: text(raw['title'], 200), url, driver,
    generation: id(raw['generation']), displayEpoch: raw['displayEpoch'] === undefined ? undefined : id(raw['displayEpoch']),
    loading: boolean(raw['loading']), ready: boolean(raw['ready']), error: nullable(raw['error'], 400),
    waiting: boolean(raw['waiting']), canGoBack: boolean(raw['canGoBack']), canGoForward: boolean(raw['canGoForward']),
    agentSessionId: raw['agentSessionId'] === null ? null : id(raw['agentSessionId']),
    workflows: raw['workflows'] === undefined ? [] : list(raw['workflows'], 4, workflow),
  };
}

function help(value: unknown): Help {
  const raw = object(value), kind = raw['kind'];
  if (kind !== 'action' && kind !== 'element' || raw['status'] !== 'pending') throw invalidResponse();
  return { kind, id: uuid(raw['id']), tabId: uuid(raw['tabId']), message: text(raw['message'], 2000), sessionId: id(raw['sessionId']) };
}

export function browserState(value: unknown, target: PhoneTarget): BrowserState {
  const raw = object(value);
  if (raw['taskId'] !== target.taskId || raw['scopeId'] !== target.scopeId || raw['privacy'] !== 'content-withheld') throw invalidResponse();
  const tabs = list(raw['tabs'], 12, tab), active = raw['active'] === null ? null : uuid(raw['active']);
  const names = new Set(tabs.map(tab => tab.id));
  if (names.size !== tabs.length || active && !names.has(active)) throw invalidResponse();
  const ports = list(raw['ports'], 32, id);
  if (ports.some(port => port > 65535)) throw invalidResponse();
  const requests = raw['agentRequests'] === undefined ? [] : list(raw['agentRequests'], 4, help);
  if (new Set(requests.map(request => request.id)).size !== requests.length ||
      requests.some(request => !names.has(request.tabId))) throw invalidResponse();
  return {
    ...target, revision: count(raw['revision']), active, tabs, ports: [...new Set(ports)],
    video: raw['videoStream'] === 'h264', phoneChooser: raw['phoneChooser'] === 1,
    phoneDownload: raw['phoneDownload'] === 1,
    picking: boolean(raw['picking']) || raw['picked'] != null,
    notice: raw['attention'] === undefined ? undefined : text(object(raw['attention'])['message'], 400),
    requests,
  };
}

export interface DownloadReview {
  readonly reviewId: string;
  readonly name: string;
  readonly origin: string | null;
  readonly size: number;
}

export function downloadReview(value: unknown, expected: string): DownloadReview {
  const raw = object(value), name = text(raw['name'], 200), origin = nullable(raw['origin'], 300);
  const size = count(raw['size']), reviewId = uuid(raw['reviewId']);
  if (Object.keys(raw).length !== 4 || raw['origin'] !== origin || name !== expected || !name ||
      /^[. ]|[. ]$|[\\/:"<>|?*∕⁄／＼\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name) ||
      size > 32 * 1024 * 1024 || origin !== null && (!/^https?:\/\//.test(origin) || new URL(origin).origin !== origin)) {
    throw invalidResponse();
  }
  return { reviewId, name, origin, size };
}

interface Picture extends ScreenSize {
  readonly sequence: number;
  readonly displayEpoch?: number;
}
export interface Jpeg extends Picture { readonly id: number; readonly data: Uint8Array }
export interface Video extends Picture { readonly subscription: string; readonly tabId: string; readonly video: H264Packet }

/** Browser host packets start with a big-endian JSON length. Size here means CSS viewport, not decoder allocation. */
export function browserPicture(buffer: ArrayBuffer): Jpeg | Video {
  const length = new DataView(buffer).getUint32(0);
  if (!length || length > 1024 || buffer.byteLength <= 4 + length || buffer.byteLength - length - 4 > 3_000_000) throw invalidResponse();
  const raw = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buffer, 4, length))));
  const width = id(raw['width']), height = id(raw['height']), sequence = id(raw['sequence']);
  const displayEpoch = raw['displayEpoch'] === undefined ? undefined : id(raw['displayEpoch']);
  if (width > 2560 || height > 1600) throw invalidResponse();
  const data = new Uint8Array(buffer, length + 4);
  if (raw['event'] === 'video') {
    const video = object(raw['video']);
    if (video['codec'] !== 'avc1.42E02A') throw invalidResponse();
    return { sequence, width, height, displayEpoch, tabId: uuid(raw['tabId']), subscription: uuid(raw['subscription']),
      video: { data, codec: 'avc1.42E02A', timestamp: count(video['timestamp']), key: boolean(video['key']), epoch: uuid(video['epoch']) } };
  }
  if (raw['event'] !== undefined) throw invalidResponse();
  return { sequence, width, height, displayEpoch, data, id: id(raw['id']) };
}
