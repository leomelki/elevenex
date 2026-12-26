import { spawn } from 'node:child_process';
import type { Duplex } from 'node:stream';
import type { RuntimeReplacement } from '../../remote/runtime-handoff';

/** One authenticated stream owns one stdio bridge, never the shared daemon. */
export class LinuxBridges {
  private readonly active = new Map<() => void, Promise<void>>();
  private closed = false;

  constructor(private readonly root: string, private readonly target: RuntimeReplacement) {}

  accept(stream: Duplex): void {
    if (stream.destroyed) return;
    if (this.closed || this.active.size >= 32) { stream.destroy(); return; }
    const { executable, runtime, installation, version } = this.target;
    const env = { ...process.env };
    for (const key of ['SSH_AUTH_SOCK', 'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[key];
    // Background Connect sessions have no authority to hand off a running
    // SSH daemon at another revision or to forward the installer's SSH agent.
    const child = spawn(executable, [runtime, 'bridge', this.root, installation, version, 'join'], {
      cwd: this.root, stdio: ['pipe', 'pipe', 'ignore'], env,
    });
    let stopping = false;
    let timer: NodeJS.Timeout | undefined;
    const close = () => {
      if (stopping) return;
      stopping = true;
      stream.destroy();
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      }
    };
    const exited = new Promise<void>(resolve => child.once('close', () => {
      close();
      clearTimeout(timer);
      this.active.delete(close);
      resolve();
    }));
    this.active.set(close, exited);
    child.on('error', close);
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    stream.once('error', close);
    stream.once('end', close);
    stream.once('close', close);
    stream.pipe(child.stdin);
    child.stdout.pipe(stream);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    for (const close of this.active.keys()) close();
    await Promise.all(this.active.values());
  }
}
