import { TestBed } from '@angular/core/testing';
import { FocusNavigationService, KEYBOARD_NAVIGATION_CLASS } from './focus-navigation.service';

describe('focus navigation', () => {
  afterEach(() => TestBed.resetTestingModule());

  const navigating = () => document.documentElement.classList.contains(KEYBOARD_NAVIGATION_CLASS);

  it('marks Tab navigation, ignores typing, ends on pointer input and cleans up', () => {
    TestBed.inject(FocusNavigationService);
    const field = document.body.appendChild(document.createElement('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(navigating()).toBe(false);

    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(navigating()).toBe(true);

    field.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(navigating()).toBe(false);

    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'F6', bubbles: true }));
    expect(navigating()).toBe(true);
    TestBed.resetTestingModule();
    expect(navigating()).toBe(false);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(navigating()).toBe(false);
    field.remove();
  });
});
