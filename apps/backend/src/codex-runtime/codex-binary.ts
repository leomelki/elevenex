import { findBinary, findBinaryAsync } from '../config/system-paths.js';
import { binaryIdentity } from '../config/binary-identity.js';

/** Small async check; follows npm/native-install symlinks to the actual file. */
export async function codexBinaryIdentity(
  binary?: string,
): Promise<string | null> {
  try {
    binary ??= await resolveCodexBinaryAsync();
    return binaryIdentity(binary);
  } catch {
    // An unavailable identity must not cause an unnecessary server restart.
    return null;
  }
}

export async function resolveCodexBinaryAsync(): Promise<string> {
  const configured = process.env.ELEVENEX_CODEX_BIN?.trim();
  return (
    (await findBinaryAsync(configured || 'codex')) ?? configured ?? 'codex'
  );
}

/**
 * Resolves the codex binary to spawn (for app-server, login, --version,
 * model-catalog refresh, and one-shot generation). Users manage the CLI
 * independently so every Codex feature uses the same current installation.
 *
 * Path lookup is cached by system-paths and invalidated on provider refresh.
 */
export function resolveCodexBinary(): string {
  const configuredPath = process.env.ELEVENEX_CODEX_BIN?.trim();
  return selectCodexBinary(
    findBinary('codex'),
    configuredPath ? (findBinary(configuredPath) ?? configuredPath) : undefined,
  );
}

export function selectCodexBinary(
  installedBinary: string | null,
  configuredBinary?: string,
): string {
  return configuredBinary || installedBinary || 'codex';
}
