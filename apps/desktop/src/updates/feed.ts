import type { DesktopInstaller } from '@elevenex/shared';
import { boundedBody, releaseResponse, type Fetch } from '../backend/download';

const repository = 'leomelki/elevenex';
export const projectUrl = 'https://github.com/' + repository;

export interface Installation {
  readonly channel: string;
  readonly build: number;
  readonly version: string;
  readonly installer: DesktopInstaller;
  readonly archive: string;
}

export interface Candidate {
  readonly version: string;
  readonly build: number;
  readonly url: string;
  readonly digest: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function installation(metadata: unknown, platform: string, arch: string, appImage: boolean): Installation | null {
  if (!record(metadata)) return null;
  const { channel, build, version, tag } = metadata;
  if (typeof channel !== 'string' || !['main', 'master', 'feat/new-ui'].includes(channel)
    || typeof build !== 'number' || !Number.isSafeInteger(build) || build < 1
    || typeof version !== 'string' || !/^[a-f0-9]{40}$/.test(version) || tag !== 'runtime-' + version) return null;
  const base = { channel, build, version };
  const prefix = 'elevenex-new-desktop-';
  if (platform === 'darwin' && arch === 'arm64') return { ...base, installer: 'mac', archive: prefix + 'macos-arm64.zip' };
  if (platform === 'win32' && arch === 'x64') return { ...base, installer: 'nsis', archive: prefix + 'windows-x64.exe' };
  if (platform !== 'linux' || !['x64', 'arm64'].includes(arch)) return null;
  return appImage
    ? { ...base, installer: 'appimage', archive: prefix + (arch === 'x64' ? 'linux-x86_64.AppImage' : 'linux-arm64.AppImage') }
    : { ...base, installer: 'deb', archive: prefix + (arch === 'x64' ? 'linux-amd64.deb' : 'linux-arm64.deb') };
}

/** Release tags encode commits, and also include PRs. Query only successful push
 * builds of the installed branch, then pin every asset to that exact revision. */
export async function discover(current: Installation, signal: AbortSignal, request: Fetch = fetch): Promise<Candidate | null> {
  const url = new URL('https://api.github.com/repos/' + repository + '/actions/workflows/release-assets.yml/runs');
  url.search = new URLSearchParams({ branch: current.channel, event: 'push', status: 'success', per_page: '1', exclude_pull_requests: 'true' }).toString();
  const response = await request(url, { signal, redirect: 'error', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Elevenex-Desktop' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Release lookup failed');
  }
  const data: unknown = JSON.parse((await boundedBody(response, 256 * 1024)).toString());
  const run: unknown = record(data) && Array.isArray(data['workflow_runs']) ? data['workflow_runs'][0] : null;
  if (!record(run) || run['event'] !== 'push' || run['conclusion'] !== 'success' || run['head_branch'] !== current.channel) throw new Error('Unexpected release run');
  const { head_sha: version, run_number: build } = run;
  if (typeof build !== 'number' || !Number.isSafeInteger(build) || build < 1
    || typeof version !== 'string' || !/^[a-f0-9]{40}$/.test(version)) throw new Error('Invalid release identity');
  if (build <= current.build || version === current.version) return null;
  const tag = 'runtime-' + version;
  const base = projectUrl + '/releases/download/' + tag + '/';
  const manifest = await releaseResponse(base + 'manifest-new-desktop.json', signal, request);
  const release: unknown = JSON.parse((await boundedBody(manifest, 64 * 1024)).toString());
  if (!record(release) || release['desktopBuild'] !== build || release['version'] !== version || release['releaseTag'] !== tag
    || release['ref'] !== 'refs/heads/' + current.channel || release['pullRequest'] !== null
    || !Array.isArray(release['desktop'])) throw new Error('Unexpected release manifest');
  const matches: unknown[] = release['desktop'].filter((item: unknown) => record(item) && item['archive'] === current.archive);
  const asset = matches[0];
  if (matches.length !== 1 || !record(asset) || typeof asset['sha256'] !== 'string' || !/^[a-f0-9]{64}$/.test(asset['sha256'])) {
    throw new Error('Missing or invalid installer');
  }
  return { version, build, url: base + current.archive, digest: asset['sha256'] };
}
