import { binaryIdentity } from '../config/binary-identity.js';
import {
  findBinaryAsync,
  refreshLoginShellEnv,
} from '../config/system-paths.js';
import { resolveOpenCodeBinary } from '../opencode-runtime/opencode-version.js';
import type {
  AgentProviderModelCatalogPayload,
  AgentRuntimeProvider,
} from './agent-runtime.types.js';

const PICKER_CHECK_MS = 10_000;

async function installation(id: string): Promise<string | null> {
  let command: string;
  switch (id) {
    case 'claude':
      command = process.env.ELEVENEX_CLAUDE_BIN?.trim() || 'claude';
      break;
    case 'codex':
      command = process.env.ELEVENEX_CODEX_BIN?.trim() || 'codex';
      break;
    case 'opencode':
      command = await resolveOpenCodeBinary();
      break;
    case 'antigravity':
      command = 'agy';
      break;
    case 'pi':
      command = 'pi';
      break;
    default:
      return null;
  }
  const binary = await findBinaryAsync(command);
  return binary ? binaryIdentity(binary) : null;
}

type Probe = Promise<AgentProviderModelCatalogPayload | null>;
type CatalogProvider = Pick<AgentRuntimeProvider, 'getModelCatalog'> & {
  info: { id: string };
};

/** One entry per registered harness. Providers retain ownership of catalogs and live sessions. */
export class AgentCliDiscovery {
  private readonly identities = new Map<string, string | null>();
  private readonly checked = new Map<string, number>();
  private readonly pending = new Map<
    string,
    { manual: boolean; probe: Probe }
  >();
  private closed = false;

  close(): void {
    this.closed = true;
  }

  check(
    provider: CatalogProvider,
    mode: 'picker' | 'background' | 'manual',
  ): Probe {
    const id = provider.info.id;
    const running = this.pending.get(id);
    if (this.closed) return Promise.resolve(null);
    if (running && (mode !== 'manual' || running.manual)) return running.probe;
    const last = this.checked.get(id);
    if (
      mode === 'picker' &&
      last !== undefined &&
      performance.now() - last < PICKER_CHECK_MS
    )
      return Promise.resolve(null);

    const probe: Probe = Promise.resolve()
      .then(async () => {
        if (mode === 'picker')
          await refreshLoginShellEnv(false, PICKER_CHECK_MS);
        if (this.closed || this.pending.get(id)?.probe !== probe) return null;
        const current = await installation(id);
        if (this.closed || this.pending.get(id)?.probe !== probe) return null;
        this.checked.set(id, performance.now());
        // Initial discovery runs alongside each provider's own startup probe.
        if (
          mode !== 'manual' &&
          (!this.identities.has(id) || this.identities.get(id) === current)
        ) {
          this.identities.set(id, current);
          return null;
        }
        if (!provider.getModelCatalog) return null;
        const catalog = await provider.getModelCatalog(true);
        // A replacement may be briefly unavailable during installation. Retry
        // after the throttle instead of marking a failed probe as up-to-date.
        if (
          !this.closed &&
          this.pending.get(id)?.probe === probe &&
          !catalog.unavailableReason
        )
          this.identities.set(id, current);
        return catalog;
      })
      .finally(() => {
        if (this.pending.get(id)?.probe === probe) this.pending.delete(id);
      });
    this.pending.set(id, { manual: mode === 'manual', probe });
    return probe;
  }
}
