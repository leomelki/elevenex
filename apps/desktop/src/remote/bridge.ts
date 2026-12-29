import type { EngineUsage } from '@elevenex/shared';
import { failure } from './failure';
import type { Link } from './link';
import { ENGINE_PROTOCOL } from './release';

/** What `apps/engine/crates/remote/src/bridge.rs` tells about itself. */
export interface Ready {
  readonly version: string;
  readonly background: boolean;
  /** Tells the listener when a restart was wanted and nobody is signed in to Windows. */
  readonly signedOut: (heard: () => void) => () => void;
}

function usage(value: unknown, earlier: unknown): EngineUsage {
  const counts = (value ?? {}) as Record<string, unknown>;
  const count = (name: string) => { const n = counts[name]; return Number.isSafeInteger(n) && Number(n) >= 0 ? Number(n) : 0; };
  return { desktops: count('desktops'), agents: count('agents'), terminals: count('terminals'), apps: count('apps'), ...(earlier === true ? { earlier } : {}) };
}

/** Only a compatible bridge can offer a non-disruptive connection instead of waiting. */
export type UpdateWaiting = (usage: EngineUsage, update: () => void, join?: () => void) => void;

/** Follow the other end of a link until its engine can be used. */
export function followBridge(connect: (news: (news: unknown) => void) => Link, options: {
  readonly waiting?: UpdateWaiting;
  /** Why the connection ended, if that is known better elsewhere. */
  readonly gone?: () => Promise<never>;
}): { readonly link: Link; readonly ready: Promise<Ready> } {
  const listeners = new Set<() => void>();
  let resolve!: (ready: Ready) => void, reject!: (error: unknown) => void;
  const ready = new Promise<Ready>((yes, no) => { resolve = yes; reject = no; });
  ready.catch(() => undefined);
  const link = connect(input => {
    const news = (input ?? {}) as Record<string, unknown>;
    switch (news['news']) {
      case 'waiting': {
        const active = usage(news['usage'], news['earlier']);
        const join = news['canJoin'] === true && !active.earlier ? () => link.order('join') : undefined;
        options.waiting?.(active, () => link.order('update'), join);
        return;
      }
      case 'ready': {
        const { version, protocol } = news;
        if (protocol !== ENGINE_PROTOCOL) { reject(failure('runtime', 'compatibility', 'Update Elevenex on both computers to the same version.', 'retry')); return; }
        if (typeof version !== 'string' || !/^[a-f0-9]{40}$/.test(version)) throw new Error('Unknown version');
        resolve({ version, background: news['background'] === true, signedOut: heard => { listeners.add(heard); return () => listeners.delete(heard); } });
        return;
      }
      case 'signedOut': for (const heard of listeners) heard(); return;
      case 'failed': {
        const message = typeof news['message'] === 'string' ? news['message'].slice(0, 1000) : 'The engine on this machine could not be used.';
        reject(failure('runtime', news['code'] === 'too-old' ? 'compatibility' : 'configuration', message, 'retry'));
        link.close();
        return;
      }
      // Another version may have more to say.
      default:
    }
  });
  void link.closed.then(() => options.gone?.()).then(() => reject(new Error('The connection was closed.')), reject);
  return { link, ready };
}
