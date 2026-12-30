import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendClientState, BackendInfo, BackendResult, ImportedData } from '@elevenex/shared';
import { BackendClientService } from '../backend/backend-client.service';
import { ImportNoticeComponent, describeImport } from './import-notice.component';

const data: ImportedData = {
  from: '/home/ada/.elevenex/desktop/data', at: 7, projects: 2, openTasks: 1, closedTasks: 0, conversations: 27,
  left: [{ what: 'project notes', count: 3 }],
};

async function show(imported: ImportedData | undefined) {
  const state = signal<BackendClientState>({ revision: 1, scope: { id: 'one', environment: { kind: 'local' } } });
  const info = vi.fn(async (): Promise<BackendResult<BackendInfo>> => ({ ok: true, value: { backendSha: 'a'.repeat(40), ...(imported ? { imported } : {}) } }));
  TestBed.configureTestingModule({ providers: [{ provide: BackendClientService, useValue: { state, info } }] });
  const fixture = TestBed.createComponent(ImportNoticeComponent);
  const element: HTMLElement = fixture.nativeElement;
  await fixture.whenStable();
  return { fixture, element, state, info };
}

describe('ImportNoticeComponent', () => {
  afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); });

  it('says what came over and what did not, once', async () => {
    const { fixture, element } = await show(data);
    expect(element.textContent).toContain('2 projects, 1 open task, and 27 conversations.');
    expect(element.textContent).toContain('Not carried over: 3 project notes.');
    element.querySelector<HTMLButtonElement>('button')!.click();
    await fixture.whenStable();
    expect(element.querySelector('ex-toast')).toBeNull();
    TestBed.resetTestingModule();
    expect((await show(data)).element.querySelector('ex-toast')).toBeNull();
    TestBed.resetTestingModule();
    expect((await show({ ...data, at: 8 })).element.querySelector('ex-toast')).not.toBeNull();
  });

  it('stays silent where there was nothing', async () => {
    expect((await show(undefined)).element.querySelector('ex-toast')).toBeNull();
    TestBed.resetTestingModule();
    expect((await show({ ...data, projects: 0 })).element.querySelector('ex-toast')).toBeNull();
  });

  it('forgets the machine that was left', async () => {
    const { fixture, element, state } = await show(data);
    expect(element.querySelector('ex-toast')).not.toBeNull();
    state.set({ revision: 2, scope: null });
    await fixture.whenStable();
    expect(element.querySelector('ex-toast')).toBeNull();
  });

  it('gives the reason and the place when it failed', () => {
    const { title, detail } = describeImport({ ...data, failed: 'The earlier database could not be read.' });
    expect(title).toBe('Your earlier projects are not here yet');
    expect(detail).toMatch(/could not be read\. They are unchanged in \/home\/ada/);
  });
});
