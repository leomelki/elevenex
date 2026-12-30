import type { WorkspaceWatch, WorkspaceWatchEvent } from '@elevenex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceChange } from '../testing/samples';
import { WorkspaceFollower } from './workspace-follower';

function setup() {
  const streams: { scope: string; watch: WorkspaceWatch; open: boolean; send(event: WorkspaceWatchEvent): void }[] = [];
  const changed = vi.fn(), lost = vi.fn();
  const follower = new WorkspaceFollower({ workspaceEvents: (scope, watch, send) => {
    const stream = { scope, watch, open: true, send };
    streams.push(stream);
    return { close: () => { stream.open = false; } };
  } }, changed, lost);
  const change = (at: string) => ({ type: 'change', change: workspaceChange({ at }) }) as const;
  return { follower, streams, changed, lost, change };
}

describe('following the workspace', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('begins at the earliest of what was read, for the task that is shown when the window has settled', () => {
    const { follower, streams } = setup();
    follower.follow({ scope: 'a', task: undefined });
    vi.runAllTimers();
    expect(streams).toEqual([]);
    follower.begin('a', 'run:12', 'run:9');
    for (const task of [1, 2, 3]) follower.follow({ scope: 'a', task });
    vi.runAllTimers();
    expect(streams.map(({ scope, watch }) => [scope, watch])).toEqual([['a', { after: 'run:9', task: 3 }]]);
  });

  it('goes on after the last change for another task, and when the window can be seen again', () => {
    const { follower, streams, change, changed } = setup();
    follower.begin('a', 'run:1'); follower.follow({ scope: 'a', task: 1 }); vi.runAllTimers();
    streams[0]!.send(change('run:5'));
    // What is read later does not take it back.
    follower.begin('a', 'run:3');
    follower.follow({ scope: 'a', task: 2 });
    expect(streams[0]!.open).toBe(false);
    streams[0]!.send(change('run:6'));
    vi.runAllTimers();
    follower.follow(null); vi.runAllTimers();
    expect(streams.map(stream => stream.open)).toEqual([false, false]);
    follower.follow({ scope: 'a', task: 2 }); vi.runAllTimers();
    expect(streams.map(stream => stream.watch.after)).toEqual(['run:1', 'run:5', 'run:5']);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('says that it cannot follow, and begins anew once everything was read again', () => {
    const { follower, streams, lost } = setup();
    follower.begin('a', 'run:1'); follower.follow({ scope: 'a', task: 1 }); vi.runAllTimers();
    streams[0]!.send({ type: 'reconnecting' });
    expect(lost).not.toHaveBeenCalled();
    streams[0]!.send({ type: 'closed', error: { code: 'invalid-response', message: 'Not understood.' } });
    expect(lost).toHaveBeenCalledExactlyOnceWith('Not understood.');
    follower.follow({ scope: 'a', task: 2 }); vi.runAllTimers();
    expect(streams).toHaveLength(1);
    follower.begin('a', 'run:7'); vi.runAllTimers();
    expect(streams[1]?.watch).toEqual({ after: 'run:7', task: 2 });
  });

  it('waits for what was read on the engine that is shown', () => {
    const { follower, streams } = setup();
    follower.begin('a', 'run:1'); follower.follow({ scope: 'b', task: 1 }); vi.runAllTimers();
    expect(streams).toEqual([]);
    follower.begin('b', 'other:1'); vi.runAllTimers();
    expect(streams.map(stream => stream.scope)).toEqual(['b']);
    follower.close();
    expect(streams[0]!.open).toBe(false);
  });
});
