import type { PhoneDocument } from '../host/connect-document';

/** Once the marker is consumed, retain only the choice of exit. A native
 * document (including a rejected one) must never replay its launch. */
export function prepareLaunch(doc: Document, kind: PhoneDocument['kind']): void {
  const screen = doc.getElementById('phone-launch');
  if (!screen) return;
  const browser = kind === 'browser';
  screen.dataset['entry'] = browser ? 'browser' : 'native';
  for (const link of screen.querySelectorAll('a')) {
    if (link.getAttribute('href') === (browser ? '/' : '/phone/machines')) link.hidden = false;
    else link.remove();
  }
}

export function failLaunch(doc: Document): boolean {
  const screen = doc.getElementById('phone-launch');
  if (!screen) return false;
  screen.setAttribute('data-failed', '');
  const heading = screen.querySelector('h1');
  const message = screen.querySelector('p');
  if (heading) heading.textContent = 'Couldn’t start Elevenex';
  if (message) message.textContent = screen.dataset['entry'] === 'native'
    ? 'Open this workspace again from Machines. If it still won’t open, check for an app update.'
    : 'Reload the page to try again. If it still won’t open, check that your browser is up to date.';
  return true;
}
