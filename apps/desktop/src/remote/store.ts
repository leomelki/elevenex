import { readFile, stat } from 'node:fs/promises';
import { AtomicJsonFile } from '../atomic-json-file';
import type { EnvironmentContext, EnvironmentSelection, RemoteForwardInput, RemoteHost } from '@elevenex/shared';
import type { SavedWaitingWriting } from './waiting-writing-store';
import * as validate from './validation';

export interface SavedWindow {
  selection: EnvironmentSelection;
  contexts: Record<string, EnvironmentContext>;
  /** Intentional disconnect remains disconnected after relaunch. */
  connect: boolean;
  waiting?: Record<string, SavedWaitingWriting>;
  forwards: Record<string, (RemoteForwardInput & { id: string })[]>;
}
export interface RemoteSettings { hosts: RemoteHost[]; windows: SavedWindow[] }
export const emptyContext = (): EnvironmentContext => ({ projectId: null, taskId: null, sessionId: null, draft: '', cursor: null });
export const emptyWindow = (): SavedWindow => ({ selection: { kind: 'local' }, contexts: {}, connect: false, forwards: {} });
export const environmentKey = (value: EnvironmentSelection): string => value.kind === 'local' ? 'local' : value.hostId;

/** One application owner serializes atomic writes. Never stores challenge replies. */
export class RemoteSettingsStore {
  private readonly writer: AtomicJsonFile;
  private readonly accountWriter: AtomicJsonFile;
  private hasAccountData = false;
  constructor(private readonly path: string) {
    this.writer = new AtomicJsonFile(path, 16 * 1024 * 1024);
    this.accountWriter = new AtomicJsonFile(path + '.connect', 16 * 1024 * 1024, true);
  }

  // Keep the SSH settings readable by earlier releases. This file carries
  // only view and forward state, never destinations or permission to dial.
  private async accountWindows(): Promise<unknown[]> {
    const path = this.path + '.connect';
    try {
      if ((await stat(path)).size > 16 * 1024 * 1024) throw Error('Account settings too large');
      const saved = validate.object(JSON.parse(await readFile(path, 'utf8')), ['version', 'windows']);
      if (saved['version'] !== 1 || !Array.isArray(saved['windows']) || saved['windows'].length > 32) throw Error('Invalid account settings');
      this.hasAccountData = true;
      return saved['windows'];
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async load(): Promise<RemoteSettings> {
    try {
      if ((await stat(this.path)).size > 16 * 1024 * 1024) throw new Error('Remote settings exceed their size limit');
      const input = validate.object(JSON.parse(await readFile(this.path, 'utf8')), ['version', 'hosts', 'windows']);
      if (input['version'] !== 1 || !Array.isArray(input['hosts']) || input['hosts'].length > 100 || !Array.isArray(input['windows']) || input['windows'].length > 32) throw new Error('Invalid remote settings');
      const hosts = input['hosts'].map((value: unknown) => {
        // Older saved hosts had an app-level forwarding toggle. Discard it:
        // OpenSSH configuration is now the sole owner of forwarding policy.
        const { id, forwardAgent, ...host } = validate.object(value, ['id', 'name', 'hue', 'host', 'user', 'port', 'identityFile', 'configFile', 'forwardAgent']);
        if (forwardAgent !== undefined && typeof forwardAgent !== 'boolean') throw new Error('Invalid legacy forwarding setting');
        return { ...validate.hostInput(host), id: validate.id(id) };
      });
      if (hosts.some(host => validate.accountHostId(host.id)) || new Set(hosts.map(host => host.id)).size !== hosts.length) throw new Error('Duplicate saved host');
      const accountWindows = await this.accountWindows();
      const windows = input['windows'].map((value: unknown, index: number): SavedWindow => {
        const window = validate.object(value, ['selection', 'contexts', 'connect', 'forwards']);
        const selection = validate.selection(window['selection']);
        if (selection.kind === 'remote' && !hosts.some(host => host.id === selection.hostId)) throw new Error('Unknown saved host');
        if (typeof window['connect'] !== 'boolean') throw new Error('Invalid connection intent');
        const account = validate.object(accountWindows[index] ?? { contexts: {}, forwards: {} }, ['contexts', 'forwards']);
        const keys = [...new Set([...Object.keys(account['contexts'] ?? {}), ...Object.keys(account['forwards'] ?? {})])];
        if (keys.length > 50 || !keys.every(validate.accountHostId)) throw Error('Invalid account state');
        const ids = hosts.map(host => host.id);
        const contexts = { ...validate.object(window['contexts'], ['local', ...ids]), ...validate.object(account['contexts'], keys) };
        const forwards = { ...validate.object(window['forwards'], ids), ...validate.object(account['forwards'], keys) };
        const saved: SavedWindow = { selection, contexts: {}, forwards: {}, connect: window['connect'] };
        for (const [key, value] of Object.entries(contexts)) saved.contexts[key] = validate.savedContext(value);
        for (const [key, value] of Object.entries(forwards)) {
          if (!Array.isArray(value) || value.length > 32) throw new Error('Invalid saved forwards');
          saved.forwards[key] = value.map((entry: unknown) => {
            const { id, ...input } = validate.object(entry, ['id', 'remotePort', 'localPort', 'label']);
            return { ...validate.forward(input), id: validate.id(id) };
          });
        }
        return saved;
      });
      return { hosts, windows };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { hosts: [], windows: [] };
      // Preserve a damaged file for repair; never silently replace it with empty settings.
      throw new Error('Remote settings could not be read. Repair remote-settings.json in the desktop application-data directory.', { cause: error });
    }
  }

  private pending?: { local: Promise<void>; account: Promise<void>; combined: Promise<void> };
  save(settings: RemoteSettings): Promise<void> {
    const accounts: Pick<SavedWindow, 'contexts' | 'forwards'>[] = [];
    const windows = settings.windows.map(window => {
      const account = window.selection.kind === 'remote' && validate.accountHostId(window.selection.hostId);
      const contexts = { ...window.contexts }, forwards = { ...window.forwards };
      const extra: Pick<SavedWindow, 'contexts' | 'forwards'> = { contexts: {}, forwards: {} };
      for (const [id, value] of Object.entries(contexts)) if (validate.accountHostId(id)) {
        this.hasAccountData = true; extra.contexts[id] = value; delete contexts[id];
      }
      for (const [id, value] of Object.entries(forwards)) if (validate.accountHostId(id)) {
        this.hasAccountData = true; extra.forwards[id] = value; delete forwards[id];
      }
      accounts.push(extra);
      return { selection: account ? { kind: 'local' } : window.selection, contexts, connect: !account && window.connect, forwards };
    });
    const local = this.writer.write(JSON.stringify({ version: 1, hosts: settings.hosts, windows }));
    if (!this.hasAccountData) return local;
    const account = this.accountWriter.write(JSON.stringify({ version: 1, windows: accounts }));
    // Preserve each atomic writer's shared completion for a burst of edits.
    if (this.pending?.local === local && this.pending.account === account) return this.pending.combined;
    const combined = Promise.all([local, account]).then(() => undefined);
    this.pending = { local, account, combined };
    return combined;
  }
}
