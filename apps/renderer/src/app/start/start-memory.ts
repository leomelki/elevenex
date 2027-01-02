import type { SessionChatPreset, StartRequest } from '@elevenex/shared';
import { startRequest } from '../backend/http/start';
import type { StartPlace } from './start-place';

/** What was asked for and may have reached the engine. */
export interface KeptAttempt {
  readonly requestId: string;
  readonly text: string;
  readonly place: StartPlace | null;
  /** Exactly what was sent, if it was. Only this may be repeated under the same ID. */
  readonly request: StartRequest | null;
  /** It was sent to an engine that starts step by step. */
  readonly older: boolean;
  /** Files are not kept. A message that had some is given back instead of sent without them. */
  readonly files: number;
}
/** What the first frame can show before the machine answers. */
export interface StartGlimpse {
  /** This machine had goals, so its Desk is what opens. */
  readonly goals: boolean;
  readonly presets: readonly SessionChatPreset[];
  readonly defaultPreset: string | null;
}

const TEXT = 64_000;
const store = (name: 'localStorage' | 'sessionStorage'): Storage | null => {
  try { return globalThis[name] ?? null; } catch { return null; }
};
function read(storage: Storage | null, key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(storage?.getItem(key) ?? 'null');
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
  } catch { return null; }
}
function write(storage: Storage | null, key: string, value: unknown): void {
  try { if (value === null) storage?.removeItem(key); else storage?.setItem(key, JSON.stringify(value)); }
  catch { /* A full or blocked storage only costs the next first frame. */ }
}
const text = (value: unknown, most: number): value is string => typeof value === 'string' && value.length <= most;

function place(value: unknown): StartPlace | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  if (!text(row['name'], 1000)) return null;
  if (row['kind'] === 'project') return Number.isSafeInteger(row['id']) ? { kind: 'project', id: Number(row['id']), name: row['name'] } : null;
  if (row['kind'] === 'text') return { kind: 'text', name: row['name'] };
  if (!text(row['path'], 4096)) return null;
  return row['kind'] === 'repository' ? { kind: 'repository', path: row['path'], name: row['name'] }
    : { kind: 'setup', path: row['path'], name: row['name'], ...(text(row['clone'], 4096) ? { clone: row['clone'] } : {}) };
}
function preset(value: unknown): readonly SessionChatPreset[] {
  if (!value || typeof value !== 'object') return [];
  const { id, name, provider, providerLabel, model, modelLabel, reasoning, fast } = value as Record<string, unknown>;
  const words = (item: unknown) => item === null || text(item, 1000);
  return text(id, 200) && text(name, 200) && text(provider, 200) && text(providerLabel, 200) && text(modelLabel, 1000) && words(model) && words(reasoning)
    ? [{ id, name, provider, providerLabel, modelLabel, model: model as string | null, reasoning: reasoning as string | null, fast: fast === true }] : [];
}

function request(value: unknown): StartRequest | null {
  try { return value ? startRequest(value) : null; } catch { return null; }
}

/** Writing survives a reload of this window. What the next first frame shows is shared by all windows. */
export class StartMemory {
  constructor(private readonly machine: string) {}

  glimpse(): StartGlimpse {
    const row = read(store('localStorage'), this.key('look'));
    const presets = Array.isArray(row?.['presets']) ? row['presets'].slice(0, 24).flatMap(preset) : [];
    return { goals: row?.['goals'] === true, presets, defaultPreset: text(row?.['defaultPreset'], 200) ? row['defaultPreset'] : null };
  }
  remember(patch: Partial<StartGlimpse>): void { write(store('localStorage'), this.key('look'), { ...this.glimpse(), ...patch }); }

  writing(): { readonly draft: string; readonly attempt: KeptAttempt | null } {
    const row = read(store('sessionStorage'), this.key('writing')), kept = row?.['attempt'];
    const attempt = kept && typeof kept === 'object' ? kept as Record<string, unknown> : null;
    return {
      draft: text(row?.['draft'], TEXT * 2) ? row['draft'] : '',
      attempt: attempt && text(attempt['requestId'], 100) && text(attempt['text'], TEXT)
        ? { requestId: attempt['requestId'], text: attempt['text'], place: place(attempt['place']), request: request(attempt['request']),
            older: attempt['older'] === true, files: Number(attempt['files']) || 0 } : null,
    };
  }
  keep(draft: string, attempt: KeptAttempt | null): void { write(store('sessionStorage'), this.key('writing'), draft || attempt ? { draft, attempt } : null); }

  private key(part: string): string { return `elevenex.start.${part}.v1:${this.machine}`; }
}
