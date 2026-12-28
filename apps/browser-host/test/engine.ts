import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import type { BrowserCodeResult, BrowserHumanRequest, TaskBrowserState } from '@elevenex/shared';

export type State = TaskBrowserState;

/** What the engine brings to a Linux: the unpacked `browser-runtime.mjs`, and itself. */
export const onLinux = { runtime: process.env['BROWSER_RUNTIME'], helper: process.env['BROWSER_HELPER'] };

/** The other end of the channel: starts the host the way the engine does. */
export class Engine {
  readonly child: ChildProcess;
  readonly open = new Set<number>();
  readonly requests = new Map<string, BrowserHumanRequest>();
  readonly conversations = new Set(['7:1', '7:2', '8:3']);
  readonly exited: Promise<number | null>;
  stderr = '';
  private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  readonly viewers = new Map<number, TestViewer>();
  private last = 0;
  private rest = Buffer.alloc(0);
  private readonly waiting = new Set<() => void>();

  private constructor(readonly data: string, readonly ownPorts: readonly number[]) {
    this.child = spawn(process.env['HOST_NODE'] ?? process.execPath, [join(process.env['BROWSER_HOST']!, 'main.cjs')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.exited = new Promise(resolve => this.child.once('close', resolve));
    void this.exited.then(() => {
      for (const call of this.calls.values()) call.reject(new Error('The host has ended: ' + this.stderr));
      this.changed();
    });
    this.child.stdin!.on('error', () => undefined);
    this.child.stderr!.on('data', chunk => { this.stderr += String(chunk); });
    this.child.stdout!.on('data', (chunk: Buffer) => this.receive(chunk));
    this.control({ do: 'start', data, ownPorts, ...onLinux });
  }
  static async start(data?: string, ownPorts: readonly number[] = []): Promise<Engine> {
    const engine = new Engine(data ?? await mkdtemp(join(tmpdir(), 'elevenex-host-')), ownPorts);
    // A test that failed has not stopped it.
    after(() => engine.child.kill());
    return engine;
  }

  private receive(chunk: Buffer): void {
    this.rest = Buffer.concat([this.rest, chunk]);
    while (this.rest.length >= 4 && this.rest.length >= 4 + this.rest.readUInt32BE()) {
      const end = 4 + this.rest.readUInt32BE(), kind = this.rest[4], body = Buffer.from(this.rest.subarray(5, end));
      this.rest = this.rest.subarray(end);
      if (kind !== 0) {
        const viewer = this.viewers.get(body.readUInt32BE()), bytes = body.subarray(4);
        if (viewer && !viewer.slow) this.control({ do: 'drained', viewer: viewer.id, bytes: bytes.length });
        viewer?.receive(kind === 1 ? JSON.parse(bytes.toString()) as Record<string, unknown> : bytes);
      } else this.heard(JSON.parse(body.toString()) as Record<string, unknown>);
      this.changed();
    }
  }
  private heard(message: Record<string, any>): void {
    if (message['ask']) this.control({ do: 'answer', ask: message['ask'], open: this.conversations.has(`${message['task']}:${message['session']}`) });
    else if ('open' in message) { if (message['open']) this.open.add(message['task']); else this.open.delete(message['task']); }
    else if (message['requests']) for (const request of message['requests']) this.requests.set(request.id, request);
    else if (message['ended']) this.viewers.get(message['ended'])!.ended = true;
    else if (message['id']) {
      const call = this.calls.get(message['id']);
      this.calls.delete(message['id']);
      if (message['error']) call?.reject(Object.assign(new Error(message['error'].message), { code: message['error'].code }));
      else call?.resolve(message['ok']);
    }
  }

  changed(): void { for (const check of [...this.waiting]) check(); }
  /** Until something that was heard makes it true. */
  until<T>(what: () => T | undefined | false | null, limit = 20_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const value = what();
        if (!value) return;
        clearTimeout(timer); this.waiting.delete(check); resolve(value);
      };
      const timer = setTimeout(() => { this.waiting.delete(check); reject(new Error(`Waited in vain for ${what}\n${this.stderr}`)); }, limit);
      this.waiting.add(check);
      check();
    });
  }

  frame(kind: number, body: Buffer): void {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(1 + body.length); head[4] = kind;
    this.child.stdin!.write(Buffer.concat([head, body]));
  }
  control(message: object): void { this.frame(0, Buffer.from(JSON.stringify(message))); }
  begin(message: object): { id: number; result: Promise<any> } {
    const id = ++this.last;
    const result = new Promise((resolve, reject) => this.calls.set(id, { resolve, reject }));
    result.catch(() => undefined);
    this.control({ id, ...message });
    return { id, result };
  }
  call(message: object): Promise<any> { return this.begin(message).result; }
  run(code: string, { task = 7, session = 1, timeoutMs = 20_000, ports = [] as number[] } = {}): Promise<BrowserCodeResult> {
    return this.call({ do: 'run', task, session, ports, code, timeoutMs });
  }
  async view(task = 7): Promise<TestViewer> {
    const viewer = new TestViewer(this, ++this.last);
    this.viewers.set(viewer.id, viewer);
    await this.call({ do: 'view', task, ports: [], viewer: viewer.id });
    return viewer;
  }
  /** Ends it the way the engine does and returns its exit code. */
  async stop(keep = false): Promise<number | null> {
    this.child.stdin!.end();
    const code = await this.exited;
    if (!keep) await rm(this.data, { recursive: true, force: true, maxRetries: 10 });
    return code;
  }
}

export class TestViewer {
  state?: State;
  ended = false;
  slow = false;
  readonly pictures: { about: Record<string, any>; data: Buffer }[] = [];
  readonly news: Record<string, unknown>[] = [];
  private last = 0;
  private sequence = 0;
  private readonly calls = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  constructor(private readonly engine: Engine, readonly id: number) {}
  receive(message: Record<string, any> | Buffer): void {
    if (Buffer.isBuffer(message)) {
      const length = message.readUInt32BE(), about = JSON.parse(message.toString('utf8', 4, 4 + length)) as Record<string, any>;
      const picture = { about, data: message.subarray(4 + length) };
      this.pictures.push(picture);
      if (about['id']) this.settle(about['id'], picture);
    } else if (message['event'] === 'state') this.state = message['state'] as State;
    else if (message['event']) this.news.push(message);
    else if (message['failed']) { this.calls.get(message['id'])?.reject(new Error('failed')); this.calls.delete(message['id']); }
    else this.settle(message['id'], message['result']);
  }
  private settle(id: number, value: unknown): void { this.calls.get(id)?.resolve(value); this.calls.delete(id); }
  send(text: string): void {
    const body = Buffer.alloc(4 + Buffer.byteLength(text));
    body.writeUInt32BE(this.id); body.write(text, 4);
    this.engine.frame(1, body);
  }
  ask(method: string, body?: unknown): Promise<any> {
    const id = ++this.last;
    const result = new Promise((resolve, reject) => this.calls.set(id, { resolve, reject }));
    result.catch(() => undefined);
    this.send(JSON.stringify({ id, method, body }));
    return result;
  }
  show(change: object = {}): Promise<State> {
    return this.ask('layout', { width: 800, height: 600, visible: true, interactive: true, pixelRatio: 1, sequence: ++this.sequence, ...change }) as Promise<State>;
  }
  get tab() { return this.state!.tabs.find(tab => tab.id === this.state!.active)!; }
  command(command: object): Promise<State> { return this.ask('command', command) as Promise<State>; }
  input(input: object): Promise<any> { return this.ask('input', { tabId: this.tab.id, generation: this.tab.generation, input }); }
  async click(x: number, y: number): Promise<void> {
    const at = { kind: 'pointer', x, y, modifiers: 0 };
    await this.input({ kind: 'batch', events: [{ ...at, type: 'move', button: 'none', buttons: 0, clicks: 0 },
      { ...at, type: 'down', button: 'left', buttons: 1, clicks: 1 }, { ...at, type: 'up', button: 'left', buttons: 0, clicks: 1 }] });
  }
  leave(): void { this.engine.control({ do: 'leave', viewer: this.id }); }
}

export async function site(answer: RequestListener | string): Promise<{ url: string; port: number; server: Server }> {
  const server = createServer(typeof answer === 'string' ? (_, response) => response.setHeader('content-type', 'text/html').end(answer) : answer);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://localhost:${port}/`, port, server };
}
