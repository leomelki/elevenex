import { defaultLeadTitle, hasDefaultLeadTitle } from './lead-title.js';

describe('defaultLeadTitle', () => {
  it('uses a short first line as written', () => {
    expect(defaultLeadTitle('  Upgrade to Angular 22\nKeep SSR working.')).toBe(
      'Upgrade to Angular 22',
    );
  });

  it('cuts at the first sentence end within the limit', () => {
    expect(
      defaultLeadTitle(
        'Revamp checkout. Split the payment step and keep saved cards working for returning buyers.',
      ),
    ).toBe('Revamp checkout');
    expect(defaultLeadTitle('Why do refunds fail? Find out.')).toBe(
      'Why do refunds fail?',
    );
    expect(defaultLeadTitle('Bump to v1.2 everywhere')).toBe(
      'Bump to v1.2 everywhere',
    );
  });

  it('cuts a long sentence at a word boundary and marks the truncation', () => {
    const title = defaultLeadTitle(
      'Make refunds idempotent, add a refund limit per merchant, and document both for integrators',
    );
    expect(title).toBe(
      'Make refunds idempotent, add a refund limit per merchant…',
    );
    expect(title.length).toBeLessThanOrEqual(60);
    const unbroken = defaultLeadTitle('x'.repeat(80));
    expect(unbroken).toBe(`${'x'.repeat(59)}…`);
  });

  it('recognizes the current and earlier automatic names only', () => {
    const goal =
      'Make refunds idempotent, add a refund limit per merchant, and document both for integrators';
    expect(hasDefaultLeadTitle({ goal, title: defaultLeadTitle(goal) })).toBe(
      true,
    );
    expect(hasDefaultLeadTitle({ goal, title: goal })).toBe(true);
    expect(hasDefaultLeadTitle({ goal, title: 'Refund safety' })).toBe(false);
  });
});
