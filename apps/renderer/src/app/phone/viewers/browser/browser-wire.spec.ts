import { describe, expect, it } from 'vitest';
import { browserAddress, browserPicture, browserState, downloadReview } from './browser-wire';

const target = { scopeId: 'desk', taskId: 7 };
const tab = {
  id: '00000000-0000-4000-8000-000000000001', generation: 1, displayEpoch: 2, driver: 'you',
  agentSessionId: null, title: 'Preview', url: 'http://localhost:3000/', loading: false, ready: true,
  canGoBack: true, canGoForward: false, error: null, waiting: false,
};
const state = { ...target, revision: 1, privacy: 'content-withheld', active: tab.id, tabs: [tab], picking: false, ports: [] };

function packet(description: object, size = 5): ArrayBuffer {
  const header = new TextEncoder().encode(JSON.stringify(description));
  const result = new Uint8Array(4 + header.length + size);
  new DataView(result.buffer).setUint32(0, header.length);
  result.set(header, 4);
  return result.buffer;
}

describe('phone browser wire validation', () => {
  it('requires an explicit capability and exact isolated metadata, including a known byte count', () => {
    expect(browserState(state, target).phoneDownload).toBe(false);
    expect(browserState({ ...state, phoneDownload: true }, target).phoneDownload).toBe(false);
    expect(browserState({ ...state, phoneDownload: 1 }, target).phoneDownload).toBe(true);
    const detail = { reviewId: crypto.randomUUID(), name: 'Report.exe', origin: null, size: 0 };
    expect(downloadReview(detail, detail.name)).toEqual(detail);
    for (const bad of [{ token: 'private' }, { data: 'bytes' }, { size: null }, { size: 33554433 }, { size: -1 },
      { reviewId: 'not-an-id' }, { name: 'Other.exe' }, { origin: 'https://u@host' }, { origin: 'https://host/path' },
      { origin: 'file:///local' }, { origin: undefined }]) {
      expect(() => downloadReview({ ...detail, ...bad }, detail.name)).toThrow();
    }
    for (const name of ['../test', 'bad:name', 'safe\u202eexe', 'a\n']) {
      expect(() => downloadReview({ ...detail, name }, name)).toThrow();
    }
  });
  it('accepts only scoped, unique, current tabs and safe addresses', () => {
    expect(browserState(state, target).tabs[0]?.url).toBe(tab.url);
    for (const bad of [{ scopeId: 'other' }, { taskId: 1 }, { revision: -1 }, { privacy: 'other' },
      { tabs: [tab, tab] }, { active: crypto.randomUUID() }, { ports: [65536] },
      { tabs: [{ ...tab, generation: 0 }] }, { tabs: [{ ...tab, url: 'javascript:1' }] },
      { tabs: [{ ...tab, driver: 'else' }] }, { tabs: [{ ...tab, displayEpoch: -1 }] }]) {
      expect(() => browserState({ ...state, ...bad }, target)).toThrow();
    }
  });

  it('normalizes task servers without exposing a filesystem or credentials', () => {
    expect(browserAddress('localhost:8080/a')).toBe('http://localhost:8080/a');
    expect(browserAddress('example.test')).toBe('https://example.test/');
    expect(browserAddress('[::1]:3000')).toBe('http://[::1]:3000/');
    for (const input of ['file:///private', 'http://me:secret@example.test', 'data:text/html,test',
      'javascript:alert(1)', '//example.test', 'bad address', 'https://example.test/\u0001', 'https://a/' + 'a'.repeat(2048)]) {
      expect(browserAddress(input)).toBeNull();
    }
  });

  it('pins pending requests to the exact tab and rejects ambiguous identities', () => {
    const request = { id: crypto.randomUUID(), tabId: tab.id, kind: 'action', sessionId: 7, message: 'Check the page', status: 'pending' };
    expect(browserState({ ...state, agentRequests: [request] }, target).requests[0]?.id).toBe(request.id);
    for (const agentRequests of [[request, request], [{ ...request, tabId: crypto.randomUUID() }],
      [{ ...request, status: 'expired' }], [{ ...request, sessionId: -1 }], [{ ...request, message: 'x'.repeat(2001) }]]) {
      expect(() => browserState({ ...state, agentRequests }, target)).toThrow();
    }
  });

  it('bounds viewport, header and payload before decoding pictures and rejects invalid video tags', () => {
    const header = { id: 2, width: 360, height: 420, displayEpoch: 1, sequence: 4 };
    expect(browserPicture(packet(header))).toMatchObject(header);
    const video = { ...header, event: 'video', tabId: tab.id, subscription: crypto.randomUUID(),
      video: { codec: 'avc1.42E02A', key: true, timestamp: 0, epoch: crypto.randomUUID() } };
    expect(browserPicture(packet(video))).toMatchObject({ subscription: video.subscription, tabId: tab.id, video: video.video });
    for (const bytes of [new ArrayBuffer(3), packet(header, 0), packet(header, 3_000_001),
      packet({ ...header, height: 1680 }), packet({ ...header, id: -2 }), packet({ ...header, sequence: 0 }),
      packet({ ...header, extra: 'x'.repeat(1025) }), packet({ ...video, subscription: 'stale' }),
      packet({ ...video, video: { ...video.video, codec: 'untrusted' } })]) {
      expect(() => browserPicture(bytes)).toThrow();
    }
  });
});
