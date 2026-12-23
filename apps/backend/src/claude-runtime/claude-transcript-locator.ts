import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const MAX_PROJECT_KEY_LENGTH = 200;
const MAX_TRACKED_ENTRIES = 256;
const SEARCH_MISS_TTL_MS = 5_000;
const STAT_BATCH_SIZE = 32;
// Windows device names cannot be folders, so Claude ignores them too.
const PROJECT_NAME_OVERRIDE =
  /^(?!(?:con|prn|aux|nul|com\d|lpt\d)$)[a-z\d_-]{1,64}$/i;

/** The folder a Claude process started in `cwd` with `env` keeps its data in. */
export function claudeConfigDirectory(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  return (
    configured ? resolve(cwd, configured) : join(homedir(), '.claude')
  ).normalize('NFC');
}

/**
 * Mirrors how Claude Code names the folder of a project. A long path is cut
 * and gets a hash of the original path. Any other name would hide a copied
 * conversation from `claude --resume`.
 */
export function claudeProjectKey(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  // Claude honors the override only together with a custom config folder.
  const override = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME;
  if (override && PROJECT_NAME_OVERRIDE.test(override)) return override;
  const path =
    process.platform === 'darwin' ? directory.normalize('NFC') : directory;
  const key = path.replace(/[^a-zA-Z0-9]/g, '-');
  if (key.length <= MAX_PROJECT_KEY_LENGTH) return key;
  let hash = 0;
  for (let index = 0; index < path.length; index++)
    hash = ((hash << 5) - hash + path.charCodeAt(index)) | 0;
  return `${key.slice(0, MAX_PROJECT_KEY_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

/** Transcripts live at `<config folder>/projects/<project>/<session>.jsonl`. */
export function transcriptConfigDirectory(transcriptPath: string): string {
  return dirname(dirname(dirname(transcriptPath)));
}

export interface ClaudeLaunchTarget {
  readonly configDirectory: string;
  /** Where Claude looks for conversations to resume in the workspace. */
  readonly projectDirectory: string;
}

export interface ClaudeTranscriptLocatorOptions {
  /** The environment Claude is launched with in a workspace. */
  readonly launchEnvironment: (
    worktreePath: string,
  ) => Promise<NodeJS.ProcessEnv>;
  /** Custom config folders that held conversations before. */
  readonly rememberedDirectories: () => readonly string[];
  readonly rememberDirectory: (directory: string) => void;
}

/**
 * Finds saved Claude conversations in every config folder this machine uses.
 *
 * `CLAUDE_CONFIG_DIR` can differ between workspaces (shell startup files) and
 * change over time (switching accounts), so one fixed folder is not enough. The
 * expected locations cost a few `stat` calls. Listing all projects is a
 * fallback, and its result is cached.
 */
export class ClaudeTranscriptLocator {
  private readonly launchDirectories = new Map<string, string>();
  private readonly searches = new Map<
    string,
    { readonly path: string | null; readonly at: number }
  >();
  private readonly inFlight = new Map<string, Promise<string | null>>();

  constructor(private readonly options: ClaudeTranscriptLocatorOptions) {}

  /** Resolves where Claude runs for a workspace. Later lookups prefer it. */
  async launchTarget(worktreePath: string): Promise<ClaudeLaunchTarget> {
    const [env, cwd] = await Promise.all([
      this.options.launchEnvironment(worktreePath),
      realpath(worktreePath).catch(() => worktreePath),
    ]);
    const configDirectory = claudeConfigDirectory(env, cwd);
    setBounded(this.launchDirectories, worktreePath, configDirectory);
    return {
      configDirectory,
      projectDirectory: join(
        configDirectory,
        'projects',
        claudeProjectKey(cwd, env),
      ),
    };
  }

  /**
   * Returns the transcript Claude would resume, or a copy from another known
   * config folder. `preferredDirectory` defaults to the workspace's last launch.
   */
  find(
    worktreePath: string,
    sessionId: string,
    preferredDirectory = this.launchDirectories.get(worktreePath),
  ): Promise<string | null> {
    if (!/^[\w-]{1,256}$/.test(sessionId)) return Promise.resolve(null);
    const key = JSON.stringify([worktreePath, sessionId, preferredDirectory]);
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.locate(
        worktreePath,
        sessionId,
        preferredDirectory,
      ).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async locate(
    worktreePath: string,
    sessionId: string,
    preferredDirectory: string | undefined,
  ): Promise<string | null> {
    const file = `${sessionId}.jsonl`;
    const directories = new Set([
      ...(preferredDirectory ? [preferredDirectory] : []),
      claudeConfigDirectory(),
      claudeConfigDirectory({}),
      ...this.options.rememberedDirectories(),
    ]);
    // Claude resolves links in its working directory. Older Elevenex versions
    // copied transcripts under the unresolved path.
    const realWorktree = await realpath(worktreePath).catch(() => null);
    const projects = new Set(
      [realWorktree ?? worktreePath, worktreePath].map((path) =>
        claudeProjectKey(path),
      ),
    );
    let path = await firstFile(
      [...directories].flatMap((directory) =>
        [...projects].map((project) =>
          join(directory, 'projects', project, file),
        ),
      ),
    );
    // Reading a workspace's environment can start a shell. Only do so once,
    // and only when the transcript is not in a folder already known.
    if (!path && realWorktree && !this.launchDirectories.has(worktreePath)) {
      const launch = await this.launchTarget(worktreePath).catch(() => null);
      if (launch) {
        directories.add(launch.configDirectory);
        path = await firstFile([join(launch.projectDirectory, file)]);
      }
    }
    path ??= await this.search([...directories], file);
    if (path) this.remember(transcriptConfigDirectory(path));
    return path;
  }

  /** The project folder can have any name, for example after a repository moved. */
  private async search(
    directories: readonly string[],
    file: string,
  ): Promise<string | null> {
    const key = JSON.stringify([file, directories]);
    const previous = this.searches.get(key);
    if (previous?.path && (await isFile(previous.path))) return previous.path;
    if (
      previous?.path === null &&
      performance.now() - previous.at < SEARCH_MISS_TTL_MS
    )
      return null;
    let path: string | null = null;
    for (const directory of directories) {
      const projects = join(directory, 'projects');
      const names = await readdir(projects).catch((): string[] => []);
      path = await firstFile(names.map((name) => join(projects, name, file)));
      if (path) break;
    }
    setBounded(this.searches, key, { path, at: performance.now() });
    return path;
  }

  private remember(directory: string): void {
    if (
      directory !== claudeConfigDirectory({}) &&
      !this.options.rememberedDirectories().includes(directory)
    )
      this.options.rememberDirectory(directory);
  }
}

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MAX_TRACKED_ENTRIES) return;
  const [oldest] = map.keys();
  map.delete(oldest);
}

function isFile(path: string): Promise<boolean> {
  return stat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );
}

/** Keeps the caller's order while checking a bounded number of paths at once. */
async function firstFile(paths: readonly string[]): Promise<string | null> {
  for (let start = 0; start < paths.length; start += STAT_BATCH_SIZE) {
    const batch = paths.slice(start, start + STAT_BATCH_SIZE);
    const index = (await Promise.all(batch.map(isFile))).indexOf(true);
    if (index >= 0) return batch[index];
  }
  return null;
}
