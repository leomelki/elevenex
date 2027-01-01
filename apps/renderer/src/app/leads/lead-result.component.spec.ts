import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { BackendResult, LeadGoal, TaskArtefactAddress, TaskArtefactView } from '@elevenex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARTEFACT_CLIENT } from '../artefacts';
import { goalView } from './goal-view';
import { LeadResultComponent } from './lead-result.component';
import { initialLimits, LeadStore } from './lead.store';

const picture = { id: 'preview', version: 3, label: 'Dark' };
const address = { taskId: 7, id: picture.id, revision: picture.version };
const imageUrl = 'data:image/png;base64,iVBORw0KGgo=';
const goal: LeadGoal = {
  task: 3, session: 4, project: 5, revision: 6, candidate: 'abc', branch: 'work', paused: false, limits: initialLimits,
  title: 'Review', summary: 'Ready to try', brief: 'Check the review', next: 'Try it', criteria: ['Readable'],
  workers: [], used: 1, question: null, canUndo: false, changes: [],
  proof: {
    task: 7, session: 8, candidate: 'abc', stale: false, accepted: false, checker: 'Verifier', gaps: '', risk: '', undo: '',
    checks: [{ criterion: 'Readable', verdict: 'passed', observation: 'Read the diff in dark mode.', proof: { kind: 'shots', shots: [picture] } }],
  },
};
type OpenReply = BackendResult<TaskArtefactView>;
function response(taskId = 7, revision = 3, url = imageUrl): OpenReply {
  return { ok: true, value: {
    artefact: { taskId, sessionId: 8, revision, id: picture.id, title: 'Dark', publishedAt: '2026-11-29T01:10:00.000Z',
      entry: true, folder: [], format: 'image', bytes: 8, parts: [] },
    payload: { kind: 'image', url },
  } };
}

function setup() {
  const scopeId = signal('machine-one');
  const leads = { workspace: { scopeId, offline: signal(false) }, goal: signal(goal), live: signal(new Map()),
    disabled: signal(false), busy: signal(false), canPush: signal(false), view: signal(goalView(goal, false, 0)) };
  const client = {
    taskArtefactOpen: vi.fn<(_scope: string, _address: TaskArtefactAddress, _id: string) => Promise<OpenReply>>().mockResolvedValue(response()),
    taskArtefactRelease: vi.fn(async () => undefined),
  };
  TestBed.configureTestingModule({ providers: [
    { provide: ARTEFACT_CLIENT, useValue: client }, { provide: LeadStore, useValue: leads },
  ] });
  const fixture = TestBed.createComponent(LeadResultComponent);
  const root: HTMLElement = fixture.nativeElement;
  fixture.detectChanges();
  const toggle = async () => {
    root.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();
  };
  return { fixture, root, client, toggle, scopeId, leads };
}

describe('evidence in a lead result', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('fetches only an expanded proof and opens the exact verifier revision', async () => {
    const { fixture, root, client, toggle } = setup();
    expect(client.taskArtefactOpen).not.toHaveBeenCalled();
    await toggle();
    expect(client.taskArtefactOpen).toHaveBeenCalledExactlyOnceWith('machine-one', address, expect.any(String));
    const request = client.taskArtefactOpen.mock.calls[0]![2];
    const open = vi.fn();
    fixture.componentInstance.trial.subscribe(open);
    const preview = [...root.querySelectorAll('button')].find(button => button.textContent.trim() === picture.label);
    expect(preview?.querySelector('img')?.getAttribute('src')).toBe(imageUrl);
    preview!.click();
    expect(open).toHaveBeenCalledWith(address);
    await toggle();
    expect(client.taskArtefactRelease).toHaveBeenCalledExactlyOnceWith('machine-one', request);
    expect(root.querySelector('img')).toBeNull();
    await toggle();
    fixture.destroy();
    expect(client.taskArtefactRelease).toHaveBeenCalledTimes(2);
  });

  it('releases pending pictures and ignores late replies when switching machines', async () => {
    const { fixture, root, client, toggle, scopeId } = setup();
    let finish!: (value: OpenReply) => void;
    client.taskArtefactOpen.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await toggle();
    scopeId.set('machine-two');
    fixture.detectChanges();
    finish(response());
    await Promise.resolve();
    fixture.detectChanges();
    expect(client.taskArtefactRelease).toHaveBeenCalledExactlyOnceWith('machine-one', expect.any(String));
    expect(client.taskArtefactOpen).toHaveBeenCalledOnce();
    expect(root.querySelector('img')).toBeNull();
  });

  it('keeps the expanded check and its image lease across an unrelated live refresh', async () => {
    const { fixture, root, client, toggle, leads } = setup();
    await toggle();
    const updated = { ...goal, revision: goal.revision + 1, next: 'A new note', proof: { ...goal.proof! } };
    leads.goal.set(updated);
    leads.view.set(goalView(updated, false, 0));
    fixture.detectChanges();
    expect(root.querySelector('button[aria-expanded="true"]')).not.toBeNull();
    expect(root.querySelector('img')?.getAttribute('src')).toBe(imageUrl);
    expect(client.taskArtefactOpen).toHaveBeenCalledOnce();
    expect(client.taskArtefactRelease).not.toHaveBeenCalled();
  });

  it.each([response(3), response(7, 4), response(7, 3, 'https://example.test/image.png')])(
    'keeps untrusted or mismatched pictures out of the result', async reply => {
      const { root, client, toggle } = setup();
      client.taskArtefactOpen.mockResolvedValueOnce(reply);
      await toggle();
      expect(root.querySelector('img')).toBeNull();
    });
});
