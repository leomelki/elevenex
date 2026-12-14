import type { LeadMessage } from '@elevenex/shared';

// Enough real conversation on both sides of the page boundary to exercise a
// reader in the middle of a thread whose root is outside the latest page.
const retryDiscussion = [
  ['Can the bank charge twice if we retry after a timeout?', 'The processor keeps one result per payment key for **24 hours**. Retrying with that key returns the first charge.'],
  ['What happens on a second device?', 'The server now stores the key on the order. The phone and the laptop both pick up the same payment attempt.'],
  ['How do we distinguish another purchase?', 'A fresh order gets its own key, even when the cart and the amount match.'],
  ['What if the customer edits the cart?', 'Changing the total starts a new attempt. We first confirm the old one was cancelled or declined.'],
  ['Can we try a dropped connection right after approval?', 'I cut the connection after authorization. When checkout came back, it showed the original receipt. The ledger contains one charge.'],
  ['Did we send two receipts?', 'No. The receipt job also uses the payment key. The duplicate event was ignored.'],
  ['What happens if the bank has no answer yet?', 'The order stays pending. The customer sees **Checking payment** and can close the tab without losing the order.'],
  ['Can support look it up?', 'Yes. The support screen shows the order number, amount and last bank response.'],
  ['How long do we keep checking?', 'We check for two minutes in the browser. The server continues until the bank sends a final event.'],
  ['What if that event comes before the original response?', 'The handler records the charge first. A late response reads the same record and leaves the completed order alone.'],
  ['Can we cover a refund in between?', 'I refunded a pending order just after approval. Replaying the approval kept the order refunded.'],
  ['Do gift cards use the same path?', 'They have a separate reservation. I added a check that a retry spends the balance only once.'],
  ['What about partial payments?', 'Each part gets its own key. I tested a gift card followed by a card payment with a timeout.'],
  ['How does the receipt show that split?', 'It lists both amounts and the final total. The retry stays out of the customer’s receipt.'],
  ['And when the key expires?', 'Checkout looks up the original payment before inviting another attempt. If the bank is unreachable the order stays pending.'],
  ['Please test the expiry boundary.', 'Both sides of the 24-hour boundary passed. I added the case to the integration suite.'],
  ['Could support safely retry from the dashboard?', 'That action uses the same server operation. It returned the original receipt in the dashboard test.'],
  ['What should we document for integrators?', 'Reuse the order’s payment key, keep the amount unchanged, and look up the order before retrying an expired key.'],
  ['Put that in the migration guide too.', 'I linked the retry example from the migration checklist.'],
] as const;

const checkoutUpdates = [
  ['Check saved cards next.', 'A saved card now follows the same retry path as a new card.'],
  ['Test a new billing address.', 'The address changed without creating another charge.'],
  ['Can someone use a coupon twice?', 'The coupon is reserved against the order and consumed on settlement.'],
  ['Try two open tabs.', 'Both tabs showed the same confirmation after the first payment settled.'],
  ['Cover wallets too.', 'The wallet callback uses the payment reference from the order.'],
  ['Include cancelled wallets.', 'Cancelling returns to the checkout form with the cart intact.'],
  ['Check delayed settlement.', 'The confirmation now distinguishes a pending transfer from a paid order.'],
  ['How does a receipt look on mobile?', 'The order number and total fit on one screen at 360 px.'],
  ['Try keyboard checkout.', 'Focus reaches the bank challenge and returns to the order summary.'],
  ['Check the email link.', 'The link opens the original order even after the session expires.'],
  ['Did we cover guest orders?', 'Guest receipts require the signed order link.'],
  ['Review the tax breakdown.', 'The receipt matches the order total for both tax rates.'],
  ['Try an expired promotion.', 'Checkout explains the expiry and asks the customer to confirm the new total.'],
  ['Check the old mobile client.', 'Mobile 3.2 still uses the original coupon endpoint.'],
  ['Which customers would lose coupons?', 'About 12% of checkouts still come from that version.'],
  ['How is the retry change doing?', 'All **200 retry tests** settled a single charge. The fix is ready to review.'],
  ['Keep testing cards while we decide.', 'The bank challenge tests are running. We can decide on mobile compatibility independently.'],
] as const;

export const publicReply = 'Keyboard focus now returns to the delivery address after editing a saved card.';

export function journeyMessages(ago: (minutes: number) => string): LeadMessage[] {
  const rows: LeadMessage[] = [];
  function post(leadId: number, minutes: number, author: LeadMessage['author'], text: string, rootId: number | null = null, cards?: LeadMessage['cards']) {
    rows.push({ id: rows.length + 1, leadId, rootId, author, text, cards, side: false, createdAt: ago(minutes) });
  }
  post(7, 180, 'user', 'Make retries safe and retire the old coupon endpoint without breaking mobile checkout.');
  post(7, 175, 'lead', 'I split retries, mobile compatibility and checkout tests into independent tasks.');
  post(7, 170, 'user', 'Start with double taps on Pay.');
  post(7, 165, 'lead', 'I reproduced two requests from one tap on a slow connection.');
  post(7, 160, 'lead', '**One charge per order**\n\nThe fix reuses the payment key if a customer taps Pay twice or their connection drops.');
  retryDiscussion.forEach(([question, answer], i) => {
    post(7, 158 - i * 4, 'user', question, 5);
    post(7, 156 - i * 4, 'lead', answer, 5);
  });
  checkoutUpdates.forEach(([question, answer], i) => {
    post(7, 80 - i * 4, 'user', question);
    post(7, 78 - i * 4, 'lead', answer);
  });
  post(7, 12, 'lead', 'Mobile 3.2 still needs the old coupon endpoint.', null, { leadDecisionIds: [31] });
  post(7, 8, 'lead', 'All 200 retry tests settled a single charge. The fix is ready to review.', null, { leadDecisionIds: [32] });
  post(87, 65, 'user', 'Make sure I can complete checkout using only the keyboard.');
  post(87, 19, 'lead', 'All 18 keyboard checks passed. Tab order is fixed and closing the bank challenge returns focus to Pay.');
  post(87, 7, 'user', 'What happens to keyboard focus when a customer edits a saved card?');
  post(87, 3, 'lead', publicReply, rows.length);
  return rows;
}
