import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { getElevenexDataRoot } from './app-data-paths.js';
import { getBackendRuntimeRoot } from './runtime-paths.js';

type Component = 'ffmpeg' | 'onnx';
interface ComponentIdentity { readonly key: string; readonly sha256: string }
type Installer = (
  cache: string, offlineArchives: string, url: string, key: string, digest: string, entries: readonly string[], signal: AbortSignal, kind: Component,
  bundledRuntimes?: string,
) => Promise<string>;

const targets: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macos', win32: 'windows', linux: 'linux' };
const digest = /^[a-f0-9]{64}$/;
const releaseTag = /^runtime-(?:pr-[1-9]\d*-)?[a-f0-9]{40}$/;
const runtimeRequire = createRequire(__filename);

/** Components are immutable and shared across engine revisions on this machine. */
export class RuntimeComponents {
  private readonly lifetime = new AbortController();
  private readonly jobs = new Map<Component, Promise<string | undefined>>();

  ensure(component: Component): Promise<string | undefined> {
    if (this.lifetime.signal.aborted) return Promise.reject(this.lifetime.signal.reason);
    const active = this.jobs.get(component);
    if (active) return active;
    const installation = this.install(component).catch((error: unknown) => {
      this.jobs.delete(component);
      throw error;
    });
    this.jobs.set(component, installation);
    return installation;
  }

  async onModuleDestroy(): Promise<void> {
    this.lifetime.abort();
    await Promise.allSettled(this.jobs.values());
  }

  private async install(component: Component): Promise<string | undefined> {
    const root = getBackendRuntimeRoot();
    let raw: string;
    try {
      raw = await readFile(join(root, 'runtime-components.json'), 'utf8');
    } catch (error) {
      // Older and development engines keep their dependencies in node_modules.
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
    const manifest: unknown = JSON.parse(raw);
    const platform = targets[process.platform];
    const target = `${platform}-${process.arch}`;
    if (!platform || !manifest || typeof manifest !== 'object' || !('tag' in manifest)
      || typeof manifest.tag !== 'string' || !releaseTag.test(manifest.tag)
      || !('target' in manifest) || manifest.target !== target || !('components' in manifest)
      || !manifest.components || typeof manifest.components !== 'object') throw new Error('Invalid runtime component manifest');
    const value: unknown = (manifest.components as Partial<Record<Component, ComponentIdentity>>)[component];
    if (!value || typeof value !== 'object' || !('key' in value) || typeof value.key !== 'string' || !digest.test(value.key)
      || !('sha256' in value) || typeof value.sha256 !== 'string' || !digest.test(value.sha256)) {
      throw new Error(`The engine release is missing a valid ${component} component`);
    }
    const { installRuntimeComponent } = runtimeRequire(join(root, 'runtime-component-installer.cjs')) as {
      installRuntimeComponent: Installer;
    };
    const entries = component === 'onnx'
      ? [join('node_modules', 'onnxruntime-node', 'bin', 'napi-v6', process.platform, process.arch, 'onnxruntime_binding.node')]
      : [process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'];
    const data = getElevenexDataRoot();
    const cache = join(data, 'runtime-components', component);
    const runtimes = dirname(dirname(root));
    const url = `https://github.com/leomelki/elevenex/releases/download/${manifest.tag}/elevenex-${component}-${target}.tar.gz`;
    try {
      return await installRuntimeComponent(cache, join(data, 'runtime-component-archives'), url, value.key, value.sha256, entries,
        AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(180_000)]), component,
        basename(runtimes) === 'runtimes' ? runtimes : undefined);
    } catch (error) {
      this.lifetime.signal.throwIfAborted();
      throw new Error(`Could not install ${component === 'onnx' ? 'the offline dictation runtime' : 'FFmpeg'}. Check that this machine can reach the Elevenex release on GitHub, then retry.`, { cause: error });
    }
  }
}

// One engine process owns the transfers, including requests shared by Apps, Browser and Whisper.
export const runtimeComponents = new RuntimeComponents();
