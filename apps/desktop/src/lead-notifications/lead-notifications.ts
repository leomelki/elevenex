import { BrowserWindow, Notification, app } from 'electron';
import { readLeadAttentionNotices } from '@elevenex/shared';
import { applicationIcon } from '../application-identity';
import type { BackendClient } from '../backend-client/client';
import { handleForWindow, sendToWindow, type TrustedSender } from '../ipc';
import { LeadNoticeCoalescer } from './lead-notice-coalescer';

/**
 * System notifications for Leads. Each window reports what it newly observed
 * for its own scope through one typed method; the window identity comes from the
 * verified sender and the backend identity from that window's current scope, so
 * a renderer can't notify on behalf of another window or machine.
 */
export function registerLeadNotifications(client: BackendClient, trusted: TrustedSender): () => void {
  const coalescer = new LeadNoticeCoalescer({
    now: () => Date.now(),
    show: (content, activated) => {
      const notice = new Notification({ title: content.title, body: content.body, silent: content.silent, icon: applicationIcon });
      notice.once('click', activated);
      notice.show();
      return { close: () => { notice.removeAllListeners(); notice.close(); } };
    },
    activate: (windowId, scopeId, target) => {
      const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed() && candidate.webContents.id === windowId);
      if (!window) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      if (process.platform === 'darwin') app.focus({ steal: true });
      sendToWindow(windowId, 'leads:notification-activated', { scopeId, target });
    },
  });
  const tracked = new Set<number>();
  const stop = handleForWindow('leads:notify-attention', trusted, (windowId, ...args) => {
    const [scopeId, raw] = args;
    if (args.length !== 2 || typeof scopeId !== 'string' || !/^[a-f0-9-]{36}$/.test(scopeId)) throw new Error('Invalid backend scope.');
    const notices = readLeadAttentionNotices(raw);
    // A window whose scope moved on (another machine, a reconnect) reports nothing.
    const backend = client.configurationIdentity(windowId, scopeId);
    if (!backend || !notices.length || !Notification.isSupported()) return;
    const window = BrowserWindow.getAllWindows().find(candidate => !candidate.isDestroyed() && candidate.webContents.id === windowId);
    if (!window) return;
    // The global decision queue is observed in each connected window. Let the
    // focused window on this machine decide whether its current view needs a notice.
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && focused !== window) {
      const focusedId = focused.webContents.id, scope = client.state(focusedId).scope;
      if (scope && client.configurationIdentity(focusedId, scope.id) === backend) return;
    }
    if (!tracked.has(windowId)) {
      tracked.add(windowId);
      window.once('closed', () => { tracked.delete(windowId); coalescer.windowClosed(windowId); });
    }
    coalescer.report(windowId, scopeId, backend, notices);
  });
  return () => { stop(); coalescer.dispose(); tracked.clear(); };
}
