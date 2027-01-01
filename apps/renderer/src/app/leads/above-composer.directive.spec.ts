import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, expect, it } from 'vitest';
import { AboveComposerDirective } from './above-composer.directive';

@Component({
  imports: [AboveComposerDirective],
  template: `<div class="page">
    @for (chat of chats(); track chat) { <div class="chat"><div chatComposer [id]="chat"><textarea></textarea></div></div> }
    @if (card()) { <p exAboveComposer><button>Answer</button></p> }
  </div>`,
})
class PageComponent {
  readonly chats = signal<readonly string[]>([]);
  readonly card = signal(true);
}

afterEach(() => TestBed.resetTestingModule());

it('stands over the composer of whichever conversation is shown, and leaves nothing behind', () => {
  const fixture = TestBed.createComponent(PageComponent), root: HTMLElement = fixture.nativeElement;
  const show = (...chats: string[]) => { fixture.componentInstance.chats.set(chats); fixture.detectChanges(); };
  const parent = () => root.querySelector('p')?.parentElement;
  fixture.detectChanges();
  expect(parent()?.className).toBe('page');
  show('first');
  expect(parent()?.id).toBe('first');
  expect(parent()?.firstElementChild?.localName).toBe('p');
  // Another render must not move it again, or a focused button would lose its focus.
  const button = root.querySelector('button')!;
  button.focus();
  fixture.detectChanges();
  expect(document.activeElement).toBe(button);
  show('second');
  expect(parent()?.id).toBe('second');
  show();
  expect(parent()?.className).toBe('page');
  show('third');
  fixture.componentInstance.card.set(false);
  fixture.detectChanges();
  expect(root.querySelector('p')).toBeNull();
  expect(root.querySelector('#third')?.childElementCount).toBe(1);
});
