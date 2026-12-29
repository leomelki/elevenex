import type { WorkspaceWatchEvent } from '@elevenex/shared';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { workspaceChange, workspaceSession, workspaceTask } from '../../testing/samples';
import { createBackendApi } from './api';
import { HttpClient } from './client';
import { parseWorkspaceChange } from './workspace-events';

const run = crypto.randomUUID(), scope = crypto.randomUUID();
const at = (number: number) => `${run}:${number}`;
const event = (number: number, change: object) => `id: ${at(number)}\nevent: change\ndata: ${JSON.stringify(change)}\n\n`;
const invalid = 'incompatible response';

describe('changes of the workspace', () => {
  it('reads what is there and leaves the rest unchanged', () => {
    expect(parseWorkspaceChange(at(3), {})).toEqual(workspaceChange({ at: at(3) }));
    const change = { reset: true, projects: true, tasks: [workspaceTask(1)], sessions: [workspaceSession(2, 1)], gone: [3], terminals: [1], apps: [1], artefacts: [1],
      activity: { running: 1, attention: 0, projects: { 1: { running: 1, attention: 0 } } }, opened: [{ runId: scope, taskId: 1, sessionId: 2 }], gitFailed: true, doing: [{ session: 2, detail: 'Editing a.ts' }] };
    expect(parseWorkspaceChange(at(4), { ...change, unknown: 1 })).toEqual({ ...change, at: at(4) });
  });
  it('refuses a position or a row that it cannot read', () => {
    expect(() => parseWorkspaceChange('4', {})).toThrow(invalid);
    for (const change of [{ gone: ['3'] }, { sessions: [{ id: 2 }] }, { opened: [{ runId: 'x', taskId: 1, sessionId: 2 }] }, { git: { taskId: 1 } }, { doing: [{ session: 2 }] }])
      expect(() => parseWorkspaceChange(at(1), change)).toThrow(invalid);
  });

  it('follows from where the window is, and keeps one stream', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(), client = new HttpClient({ baseUrl: () => '', fetch });
    client.select({ id: scope, environment: { kind: 'local' } });
    onTestFinished(() => client.dispose());
    const encoder = new TextEncoder(), stream = (text: string) => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(text)); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    fetch.mockResolvedValueOnce(stream(event(6, { gone: [3] })));
    const events: WorkspaceWatchEvent[] = [], api = createBackendApi(client);
    api.workspaceEvents(scope, { after: at(5), task: 1 }, event => events.push(event));
    await vi.waitFor(() => expect(events).toEqual([{ type: 'change', change: workspaceChange({ at: at(6), gone: [3] }) }]));
    expect(fetch).toHaveBeenLastCalledWith('/api/desktop-workspace/events?task=1', expect.objectContaining({ headers: { Accept: 'text/event-stream', 'Last-Event-ID': at(5) } }));
    // An answer that makes no sense ends it: the window has to read everything again.
    fetch.mockResolvedValueOnce(stream(event(7, { gone: 'all' })));
    api.workspaceEvents(scope, { after: at(6) }, event => events.push(event));
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'closed', error: { code: 'invalid-response' } }));
    expect(() => api.workspaceEvents(scope, { after: 'somewhere' }, () => undefined)).toThrow();
  });
});
