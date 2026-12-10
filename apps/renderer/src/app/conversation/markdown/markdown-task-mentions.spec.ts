import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MarkdownInlineComponent } from './markdown-inline.component';
import { parseInline } from './markdown-parser';
import { MARKDOWN_TASK_MENTIONS, taskNameMatcher } from './markdown-task-mentions';

it('matches unique task names literally and leaves code and existing links intact', () => {
  const task = { taskId: '4', title: 'Fix [cart]' };
  const match = taskNameMatcher([task, { taskId: '1', title: 'Build' }, { taskId: '2', title: 'Build' }])!;
  expect(match('Build, Fix [cart] and Fix [cart]on.').filter(part => part.task).map(part => part.task)).toEqual([task]);
  TestBed.configureTestingModule({ providers: [{ provide: MARKDOWN_TASK_MENTIONS, useValue: {
    matcher: signal(match), peek: signal(async () => ({})), open: vi.fn(),
  } }] });
  const fixture = TestBed.createComponent(MarkdownInlineComponent);
  fixture.componentRef.setInput('nodes', parseInline('Inspect **Fix [cart]**, `Fix [cart]` and [Fix \\[cart\\]](https://example.com).'));
  fixture.detectChanges();
  const root: HTMLElement = fixture.nativeElement;
  expect(root.querySelectorAll('button.task-mention')).toHaveLength(1);
  expect(root.querySelector('strong button')?.textContent?.trim()).toBe(task.title);
  expect(root.querySelector('code')?.textContent).toBe(task.title);
  expect(root.querySelector('button button')).toBeNull();
  fixture.componentRef.setInput('linksEnabled', false); fixture.detectChanges();
  expect(root.querySelector('button')).toBeNull();
});
