import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeadHeaderComponent } from './lead-header.component';
import type { LeadHeaderView } from './lead.models';

const LEAD: LeadHeaderView = {
  id: 'l', title: 'Checkout revamp', project: { name: 'Payments', hue: 'ocean' }, thinking: true,
  checkout: { repo: 'web', ref: 'main', commit: '3f2a1c9', freshness: 'refreshed 2 min ago', behindBy: 0 },
  autonomy: 'auto', paused: false, taskLimit: 6, rulesCount: 2, spend: 'about $4.20 today',
  entries: [
    { entryKey: 'a', title: 'A', stage: 'merged', taskId: 'ta' },
    { entryKey: 'b', title: 'B', stage: 'ready', taskId: 'tb', pr: '#2' },
    { entryKey: 'c', title: 'C', stage: 'working', taskId: 'tc', execution: 'running' },
    { entryKey: 'd', title: 'D', stage: 'planned' },
    { entryKey: 'e', title: 'Mine now', stage: 'released', taskId: 'te' },
  ],
};

describe('LeadHeader', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined })));
  afterEach(() => vi.unstubAllGlobals());

  it('shows the read-only checkout chip, the progress label and toggles the Tasks panel', () => {
    const fixture = TestBed.createComponent(LeadHeaderComponent);
    fixture.componentRef.setInput('lead', LEAD);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('h1')?.textContent).toBe('Checkout revamp');
    expect(root.querySelector('.chip-text')?.textContent).toBe('web · main @ 3f2a1c9 · read only');
    expect(root.querySelector('.checkout')?.getAttribute('aria-label')).toContain('never changes it');
    expect(root.querySelectorAll('.pill')).toHaveLength(4);
    expect(Array.from(root.querySelectorAll('.pill'), pill => pill.getAttribute('data-tone'))).toEqual(['done', 'review', 'running', 'planned']);
    expect(root.querySelector('.label')?.textContent).toBe('1 of 4 done · 1 ready');
    const progress = root.querySelector<HTMLButtonElement>('.progress')!;
    expect(progress.getAttribute('aria-label')).toBe('Show tasks: 4 tasks, 1 done, 1 ready for review, 1 working, 1 planned');
    const toggles: unknown[] = [];
    fixture.componentInstance.panelToggle.subscribe(() => toggles.push(true));
    progress.click();
    expect(toggles).toHaveLength(1);
  });

  it('returns focus to ⋯ for an owner whose editor closes', () => {
    const fixture = TestBed.createComponent(LeadHeaderComponent);
    fixture.componentRef.setInput('lead', LEAD);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    document.body.append(root);
    fixture.componentInstance.focusActions();
    expect(document.activeElement).toBe(root.querySelector('.more'));
    root.remove();
  });

  it('inspects an individual pill with the keyboard and leaves focus on the pill after Escape', async () => {
    const fixture = TestBed.createComponent(LeadHeaderComponent);
    fixture.componentRef.setInput('lead', LEAD);
    const read = vi.fn(async () => ({ changes: { add: 12, del: 3, total: 1, paths: ['src/retries.ts'] } }));
    fixture.componentRef.setInput('peek', read);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    document.body.append(root);
    const pill = root.querySelector<HTMLButtonElement>('.inspect[aria-label^="B,"]')!;
    pill.focus();
    const request = vi.fn(), toggle = vi.fn();
    fixture.componentInstance.toolRequested.subscribe(request);
    fixture.componentInstance.panelToggle.subscribe(toggle);
    pill.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    await fixture.whenStable();
    const menu = document.querySelector<HTMLElement>('ex-task-peek')!;
    expect(menu.textContent).toContain('src/retries.ts');
    expect(read).toHaveBeenCalledWith('tb', expect.any(AbortSignal));
    expect(menu.contains(document.activeElement)).toBe(true);
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(pill);
    expect(document.querySelector('ex-task-peek')).toBeNull();
    pill.click();
    await fixture.whenStable();
    document.querySelector<HTMLButtonElement>('ex-task-peek .path')!.click();
    expect(request).toHaveBeenCalledWith({ taskId: 'tb', tool: 'changes', path: 'src/retries.ts' });
    expect(toggle).not.toHaveBeenCalled();
    root.remove();
  });

  it('shows no progress before the lead has a plan, while keeping the panel toggle', () => {
    const fixture = TestBed.createComponent(LeadHeaderComponent);
    fixture.componentRef.setInput('lead', { ...LEAD, entries: [{ entryKey: 'e', title: 'Mine now', stage: 'released', taskId: 'te' }] });
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('ex-lead-progress')).toBeNull();
    expect(root.querySelector('ex-icon-button')).not.toBeNull();
  });

  it('keeps goal completion visible when follow-up work starts', () => {
    const fixture = TestBed.createComponent(LeadHeaderComponent);
    const root = fixture.nativeElement as HTMLElement;
    fixture.componentRef.setInput('lead', { ...LEAD, goalCompletion: { time: '14:32', followUp: false } });
    fixture.detectChanges();
    expect(root.querySelector('.goal-completion')?.textContent).toMatch(/Goal complete.*14:32/);

    fixture.componentRef.setInput('lead', { ...LEAD, goalCompletion: { time: '14:32', followUp: true } });
    fixture.detectChanges();
    expect(root.querySelector('.goal-completion')?.textContent).toMatch(/Goal complete.*Follow-up/);
    expect(root.querySelector<HTMLButtonElement>('.more')?.disabled).toBe(false);
  });
});
