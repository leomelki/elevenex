import { InjectionToken } from '@angular/core';

export type PhoneDocument = { kind: 'browser' } | { kind: 'invalid' } |
  { kind: 'connect'; origin: string; secret: string };

export const PHONE_DOCUMENT = new InjectionToken<PhoneDocument>('Phone document');

export function hasMachinePicker(agent: string): boolean {
  return /(?:^|\s)ElevenexPhone\/1(?:\s|$)/.test(agent);
}

/** Consume before router startup, including on an invalid launch. Never downgrade to cookie auth. */
export function takePhoneDocument(doc: Document, href: string, agent: string): PhoneDocument {
  const markers = doc.querySelectorAll<HTMLMetaElement>('meta[name="elevenex-connect"]');
  const secret = markers[0]?.content;
  for (const marker of markers) {
    marker.removeAttribute('content');
    marker.remove();
  }
  const connect = /(?:^|\s)ElevenexConnect\/1(?:\s|$)/.test(agent);
  const url = new URL(href);
  if (!markers.length && !connect && !(url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
      url.pathname === '/phone/')) return { kind: 'browser' };
  if (!connect || !hasMachinePicker(agent) || markers.length !== 1 || !secret || !/^[a-f0-9]{64}$/.test(secret) ||
      doc.defaultView?.top !== doc.defaultView || url.hostname !== '127.0.0.1' || url.protocol !== 'http:' ||
      !Number(url.port) || href !== url.origin + '/phone/') return { kind: 'invalid' };
  return { kind: 'connect', origin: url.origin, secret };
}

/** Some WebViews expose getRandomValues on loopback but omit secure-context randomUUID. */
export function ensurePhoneUuid(random: Crypto): boolean {
  if (typeof random?.randomUUID === 'function') return true;
  if (typeof random?.getRandomValues !== 'function') return false;
  try {
    Object.defineProperty(random, 'randomUUID', { configurable: true, value: () => {
      const bytes = random.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6]! & 15) | 64;
      bytes[8] = (bytes[8]! & 63) | 128;
      const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
      return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    } });
    return true;
  } catch { return false; }
}
