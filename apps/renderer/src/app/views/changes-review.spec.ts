import { TestBed } from '@angular/core/testing';
import { ChangeListComponent } from './change-list.component';
import { DiffFileComponent } from './diff-file.component';
import { DiffReviewComponent } from './diff-review.component';
import { ChangeFile, DiffFileContent } from './view.models';

describe('Changes review usability', () => {
  const files: readonly ChangeFile[] = [
    { id: 'first', path: 'src/first.ts', status: 'M', add: 1, del: 1 },
    { id: 'second', path: 'src/second.ts', status: 'A', add: 1, del: 0 },
  ];
  const content: DiffFileContent = {
    fileId: 'first', mode: 'changes', state: 'ready',
    hunks: [{ id: 'one', heading: '@@ -1 +1 @@', lines: [
      { id: 'plain', kind: 'del', oldNumber: 123456, text: '  old();  ' },
      { id: 'tokens', kind: 'add', newNumber: 123456, text: '  next();', spans: [{ text: '  ' }, { text: 'next', token: 'function' }, { text: '();' }] },
    ] }],
  };

  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class {
      observe(): void { /* Visibility is driven explicitly in these tests. */ }
      disconnect(): void { /* No native observer in jsdom. */ }
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('preserves exact indentation and trailing whitespace for plain and tokenized code', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    fixture.componentRef.setInput('file', files[0]);
    fixture.componentRef.setInput('content', content);
    fixture.detectChanges();
    const code = fixture.nativeElement.querySelectorAll('.code') as NodeListOf<HTMLElement>;
    expect(code[0]!.textContent).toBe('  old();  ');
    expect(code[1]!.textContent).toBe('  next();');
  });

  it('keeps file actions independent from collapse and exposes updates in the compact header', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    fixture.componentRef.setInput('file', { ...files[0], changedSinceViewed: true });
    fixture.componentRef.setInput('content', content);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const viewed = vi.fn(), opened = vi.fn();
    fixture.componentInstance.viewedChange.subscribe(viewed);
    fixture.componentInstance.openRequested.subscribe(opened);
    expect(root.querySelector('[aria-label="Changed since viewed"]')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('.viewed')!.click();
    expect(viewed).toHaveBeenCalledWith({ fileId: 'first', viewed: true, rev: undefined });
    expect(root.querySelector('.fold')?.getAttribute('aria-expanded')).toBe('true');
    root.querySelector<HTMLButtonElement>('[aria-label="Open src/first.ts in Code"]')!.click();
    expect(opened).toHaveBeenCalledWith('first');
    expect(root.querySelector('.fold')?.getAttribute('aria-expanded')).toBe('true');
    root.querySelector<HTMLButtonElement>('.fold')!.click(); fixture.detectChanges();
    expect(root.querySelector('.fold')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('mounts viewed file bodies on demand and keeps a comment draft through collapse', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    fixture.componentRef.setInput('file', { ...files[0], viewed: true });
    fixture.componentRef.setInput('content', content);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const fold = root.querySelector<HTMLButtonElement>('.fold')!;
    expect(root.querySelector('[data-line-id]')).toBeNull();
    fold.click(); fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.comment')!.click(); fixture.detectChanges();
    const text = root.querySelector('textarea')!;
    text.value = 'Keep this draft';
    text.dispatchEvent(new Event('input'));
    fold.click(); fixture.detectChanges(); fixture.detectChanges();
    expect(root.querySelector('[data-line-id]')).toBeNull();
    fold.click(); fixture.detectChanges();
    expect(root.querySelector('textarea')?.value).toBe('Keep this draft');
  });

  it('folds a reopened file when Viewed changes through either the header or review keyboard action', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    fixture.componentRef.setInput('file', files[0]);
    fixture.componentRef.setInput('content', content);
    fixture.detectChanges();
    const fold = fixture.nativeElement.querySelector('.fold') as HTMLButtonElement;
    fold.click(); fixture.detectChanges();
    fold.click(); fixture.detectChanges();
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    fixture.componentRef.setInput('file', { ...files[0], viewed: true }); fixture.detectChanges();
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    fold.click(); fixture.detectChanges();
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    fixture.componentRef.setInput('file', { ...files[0], viewed: false }); fixture.detectChanges();
    fixture.componentRef.setInput('file', { ...files[0], viewed: true }); fixture.detectChanges();
    expect(fold.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps file-list navigation separate from confirmation and handles each arrow once', () => {
    const fixture = TestBed.createComponent(ChangeListComponent);
    fixture.componentRef.setInput('items', files);
    fixture.componentRef.setInput('active', 'first');
    fixture.detectChanges();
    const selected = vi.fn(), activated = vi.fn(), bubbled = vi.fn();
    fixture.componentInstance.selected.subscribe(selected);
    fixture.componentInstance.activated.subscribe(activated);
    const root: HTMLElement = fixture.nativeElement;
    root.addEventListener('keydown', bubbled);
    const list = root.querySelector('[role="listbox"]')!;
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
    expect(selected).toHaveBeenCalledExactlyOnceWith('second');
    expect(activated).not.toHaveBeenCalled();
    expect(bubbled).not.toHaveBeenCalled();
    fixture.componentRef.setInput('active', 'second');
    fixture.detectChanges();
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(activated).toHaveBeenCalledExactlyOnceWith('second');
  });

  it('keeps the file picker open while browsing and closes it when confirmed', async () => {
    const fixture = TestBed.createComponent(DiffReviewComponent);
    fixture.componentRef.setInput('files', files);
    fixture.detectChanges();
    await fixture.whenStable();
    const selected = vi.fn();
    fixture.componentInstance.fileSelected.subscribe(selected);
    const trigger = fixture.nativeElement.querySelector('.jump') as HTMLButtonElement;
    trigger.click(); fixture.detectChanges(); await fixture.whenStable();
    const list = document.querySelector('.file-menu [role="listbox"]')!;
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    fixture.detectChanges(); await fixture.whenStable();
    expect(selected).toHaveBeenCalledExactlyOnceWith('second');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    fixture.detectChanges(); await fixture.whenStable();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fixture.destroy();
  });

  it('can use the containing panel expansion control while retaining the review shortcut', () => {
    const fixture = TestBed.createComponent(DiffReviewComponent);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('[aria-label="Wider review (Ctrl+Shift+R)"]')).not.toBeNull();
    fixture.componentRef.setInput('showWideToggle', false);
    fixture.detectChanges();
    expect(root.querySelector('[aria-label="Wider review (Ctrl+Shift+R)"]')).toBeNull();
    const wide = vi.fn();
    fixture.componentInstance.wideChange.subscribe(wide);
    root.querySelector('.review')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(wide).toHaveBeenCalledExactlyOnceWith(true);
    fixture.componentRef.setInput('wide', true);
    fixture.detectChanges();
    expect(root.querySelector('[aria-label="Leave wider review (Ctrl+Shift+R)"]')).toBeNull();
    wide.mockClear();
    root.querySelector('.review')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(wide).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('chooses the wide layout from the settled width so it opens with the panel', () => {
    const fixture = TestBed.createComponent(DiffReviewComponent);
    fixture.componentRef.setInput('files', files);
    fixture.componentRef.setInput('layoutControls', false);
    fixture.componentRef.setInput('splitAvailable', true);
    fixture.componentRef.setInput('commentsEnabled', false);
    fixture.componentRef.setInput('settledWidth', 440);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const review = root.querySelector<HTMLElement>('.review')!;
    expect(review.classList).not.toContain('layout-motion');
    // The panel is still narrow when wider review starts; layout follows where it will rest.
    fixture.componentRef.setInput('wide', true);
    fixture.componentRef.setInput('settledWidth', 1200);
    fixture.detectChanges();
    expect(review.classList).toContain('navigator');
    expect(review.classList).toContain('roomy');
    expect(review.classList).toContain('layout-motion');
    expect(fixture.componentInstance.canSplit()).toBe(true);
    // Resizing applies at once rather than animating the column.
    fixture.componentRef.setInput('settledWidth', 540);
    fixture.detectChanges();
    expect(review.classList).not.toContain('navigator');
    expect(review.classList).not.toContain('layout-motion');
    expect(fixture.componentInstance.canSplit()).toBe(false);
    fixture.componentRef.setInput('settledWidth', 1200);
    fixture.detectChanges();
    fixture.componentRef.setInput('wide', false);
    fixture.componentRef.setInput('settledWidth', 440);
    fixture.detectChanges();
    expect(review.classList).not.toContain('navigator');
    expect(review.classList).toContain('layout-motion');
    expect(root.querySelector('.toolbar-fold')?.hasAttribute('inert')).toBe(false);
  });

  it('disables unavailable empty-review actions', () => {
    const fixture = TestBed.createComponent(DiffReviewComponent);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector<HTMLButtonElement>('.jump')?.disabled).toBe(true);
    expect([...root.querySelectorAll<HTMLButtonElement>('.modes button')].every(button => button.disabled)).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[aria-label="Wrap lines"]')?.disabled).toBe(true);
    expect(root.textContent).toContain('No changes to review');
  });

  it('keeps the file filter with the file list and lets the owner render layout controls', () => {
    const fixture = TestBed.createComponent(DiffReviewComponent);
    fixture.componentRef.setInput('files', files);
    fixture.componentRef.setInput('wide', true);
    fixture.componentRef.setInput('layoutControls', false);
    fixture.componentRef.setInput('filter', '');
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    // The file navigation folds away beside the navigator and leaves the tab order.
    expect(root.querySelector('.toolbar-fold')?.hasAttribute('inert')).toBe(true);
    expect(root.querySelector('[aria-label="Wrap lines"]')).toBeNull();
    const changed = vi.fn();
    fixture.componentInstance.filterChange.subscribe(changed);
    const field = root.querySelector<HTMLInputElement>('aside input[type="search"]')!;
    field.value = 'second';
    field.dispatchEvent(new Event('input'));
    expect(changed).toHaveBeenCalledExactlyOnceWith('second');
    fixture.componentRef.setInput('files', []);
    fixture.componentRef.setInput('filter', 'missing');
    fixture.detectChanges();
    expect(root.querySelector('.empty')?.textContent).toContain('No files match “missing”');
    // The sidebar field already clears itself; only the compact layout needs a separate action.
    expect(root.querySelector('.empty button')).toBeNull();
    fixture.componentRef.setInput('wide', false);
    fixture.detectChanges();
    expect(root.querySelector<HTMLButtonElement>('.jump')?.disabled).toBe(false);
    root.querySelector<HTMLButtonElement>('.empty button')!.click();
    expect(changed).toHaveBeenLastCalledWith('');
  });

  it('shows the next hunk heading on its context expander instead of a separate row', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    const line = (id: string, number: number) => ({ id, kind: 'add' as const, newNumber: number, text: id });
    fixture.componentRef.setInput('file', files[0]);
    fixture.componentRef.setInput('content', { fileId: 'first', mode: 'changes', state: 'ready', hunks: [
      { id: 'gap-0', heading: '', lines: [], gap: { row: 0, remaining: 30, placement: 'first', start: [], end: [] } },
      { id: 'one', heading: '@@ -31 +31 @@ function first', lines: [line('a', 31)] },
      { id: 'gap-1', heading: '', lines: [], gap: { row: 1, remaining: 50, placement: 'between', start: [], end: [] } },
      { id: 'two', heading: '@@ -90 +90 @@ function second', lines: [line('b', 90)] },
    ] } satisfies DiffFileContent);
    fixture.detectChanges();
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('.expander')];
    expect(rows.map(row => row.querySelector('.heading')?.textContent)).toEqual(['@@ -31 +31 @@ function first', '@@ -90 +90 @@ function second']);
    expect(rows[0]!.querySelectorAll('.context-action')).toHaveLength(1);
    expect([...rows[1]!.querySelectorAll('.context-action')].map(button => button.getAttribute('aria-label')))
      .toEqual(['Show 20 lines below the previous change', 'Show 20 lines above the next change']);
  });

  it('does not leave an empty file list in the keyboard tab order', () => {
    const fixture = TestBed.createComponent(ChangeListComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[role="listbox"]')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain('No changed files');
  });

  it('does not submit a line question while confirming IME composition', () => {
    const fixture = TestBed.createComponent(DiffFileComponent);
    fixture.componentRef.setInput('file', files[0]);
    fixture.componentRef.setInput('content', content);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector<HTMLButtonElement>('.comment')!.click(); fixture.detectChanges();
    const input = root.querySelector('textarea')!;
    const commented = vi.fn();
    fixture.componentInstance.commented.subscribe(commented);
    input.value = 'Why change this?'; input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true }));
    expect(commented).not.toHaveBeenCalled();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    expect(commented).toHaveBeenCalledWith(expect.objectContaining({ line: 123456, side: 'old', text: 'Why change this?' }));
  });
});
