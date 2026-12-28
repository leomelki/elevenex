import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { RemoteStage } from '@elevenex/shared';
import type { DownloadProgress } from '../backend/download';
import type { ConnectOptions } from './bootstrap';
import { RemoteError, failure } from './failure';
import { engineId, type EngineFile } from './release';

/** What start-up files print before our script may not grow without end. */
const NOISE = 64 * 1024;

const PROBLEMS: Readonly<Record<string, (target: string) => RemoteError>> = {
  platform: () => failure('discovery', 'compatibility', 'Elevenex runs on servers with Linux, macOS or Windows and an x64 or ARM64 processor.', 'install-prerequisites'),
  folder: () => failure('installation', 'configuration', 'Elevenex cannot write to its folder in the home directory of this account. Check the permissions there, then try again.', 'edit'),
  space: () => failure('installation', 'configuration', 'The engine could not be written on this server. Check that there is free disk space, then try again.', 'edit'),
  damaged: () => failure('installation', 'unavailable', 'The engine did not arrive complete on this server. Trying again usually helps.', 'retry', true),
  run: target => failure('installation', 'compatibility', `This server does not run the engine for ${target}. If its home directory is mounted with “noexec”, programs there cannot start.`, 'install-prerequisites'),
};

/** Follows the words of the installer until the engine takes over the connection. */
export class Setup {
  stage: RemoteStage = 'authentication';
  target?: string;
  /** A Unix shell on Windows, such as Git Bash, is not what we need there. */
  isWindows = false;
  private file?: EngineFile;

  constructor(private readonly options: Pick<ConnectOptions, 'engines' | 'files' | 'progress'>, private readonly input: NodeJS.WritableStream, private readonly signal: AbortSignal) {}

  /** Resolves right behind the installer's last word. */
  follow(output: NodeJS.ReadableStream & { unshift(chunk: Buffer): void }, nonce: string): Promise<void> {
    const mark = Buffer.from(`\nELX:${nonce}:`);
    let heard = Buffer.from('\n');
    return new Promise((resolve, reject) => {
      const done = (act: () => void) => { output.off('data', listen); output.pause(); act(); };
      const listen = (bytes: Buffer) => {
        heard = Buffer.concat([heard, bytes]);
        for (;;) {
          const at = heard.indexOf(mark), end = at < 0 ? -1 : heard.indexOf(10, at + mark.length);
          if (end < 0) break;
          const word = heard.subarray(at + mark.length, end).toString('utf8').trim();
          heard = heard.subarray(end);
          if (word === 'ready') {
            this.at('runtime');
            const rest = heard.subarray(1);
            done(() => { if (rest.length) output.unshift(rest); resolve(); });
            return;
          }
          this.hear(word).catch((error: unknown) => done(() => reject(error)));
        }
        if (heard.length > NOISE) done(() => reject(failure(this.stage, 'configuration', 'This account prints too much when it signs in. Keep its shell start-up files quiet for connections without a terminal.', 'edit')));
      };
      output.on('data', listen);
    });
  }

  private at(stage: RemoteStage, progress?: DownloadProgress): void { this.stage = stage; this.options.progress(stage, progress); }

  private async hear(word: string): Promise<void> {
    if (word.startsWith('platform:')) {
      const target = this.target = word.slice('platform:'.length);
      this.at('discovery');
      const file = this.file = await this.options.engines(target, this.signal);
      if (!file) throw failure('discovery', 'compatibility', `This version of Elevenex has no engine for ${target}.`, 'edit');
      this.input.write(`${engineId(file)} ${file.packed} ${file.digest} ${file.bytes} ${file.url ?? '-'}\n`);
    } else if (word === 'download') this.at('download');
    else if (word === 'upload') await this.upload();
    else if (word === 'install') this.at('installation');
    else if (word.startsWith('failed:')) {
      if (word === 'failed:platform' && this.stage === 'authentication') this.isWindows = true;
      const problem = PROBLEMS[word.slice('failed:'.length)];
      if (!this.isWindows && problem) throw problem(this.target ?? 'this system');
    }
  }

  private async upload(): Promise<void> {
    const file = this.file;
    if (!file) throw new Error('The installer asked for an engine it was not told about');
    this.at('download');
    const path = await this.options.files.path(file, this.signal, progress => this.options.progress('download', progress))
      .catch((error: unknown) => {
        this.signal.throwIfAborted();
        if (error instanceof RemoteError) throw error;
        throw failure('download', 'unavailable', 'Neither this server nor this computer could download the engine from GitHub. Check their internet access, then try again.', 'retry', true);
      });
    this.at('upload', { receivedBytes: 0, totalBytes: file.bytes });
    let sent = 0;
    // The input stays open: the bridge will use it.
    await pipeline(createReadStream(path), async function* (this: Setup, chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        yield chunk;
        sent += chunk.length;
        this.options.progress('upload', { receivedBytes: sent, totalBytes: file.bytes });
      }
    }.bind(this), this.input, { signal: this.signal, end: false });
  }
}
