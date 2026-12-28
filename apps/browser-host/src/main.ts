import { Socket } from 'node:net';
import { z } from 'zod';
import { Browsers } from './browsers.js';
import { Channel } from './channel.js';
import { BrowserStartError } from './chrome/start-error.js';
import { setUpFor } from './chrome/setup-command.js';
import { setUp } from './chrome/setup.js';
import { Failure } from './failure.js';
import type { Link, Viewer } from './viewer.js';

const id = z.number().int().positive().safe();
const ports = z.array(z.number().int().min(1).max(65535)).max(32);
const orders = z.discriminatedUnion('do', [
  z.object({ do: z.literal('state'), id, task: id, ports }),
  z.object({ do: z.literal('run'), id, task: id, session: id, code: z.string(), timeoutMs: z.number() }),
  z.object({ do: z.literal('reset'), id, task: id, session: id }),
  z.object({ do: z.literal('view'), id, task: id, ports, viewer: id }),
  z.object({ do: z.literal('close'), id, task: id }),
  // Without an answer.
  z.object({ do: z.literal('start'), data: z.string(), ownPorts: ports, ffmpeg: z.string().optional() }),
  z.object({ do: z.literal('ports'), task: id, ports }),
  z.object({ do: z.literal('cancel'), id }),
  /** A viewer is gone, or this many bytes for it have arrived. */
  z.object({ do: z.literal('leave'), viewer: id }),
  z.object({ do: z.literal('drained'), viewer: id, bytes: z.number() }),
  /** What `ask` wanted to know. */
  z.object({ do: z.literal('answer'), ask: id, open: z.boolean() }),
]);
type Order = z.infer<typeof orders>;
type Asked = Extract<Order, { do: 'state' | 'run' | 'reset' | 'view' | 'close' }>;

/** The engine waits a little longer than this before it ends the process. */
const PATIENCE = 4000;

function serve(): void {
  // Whatever a library prints must not end up between our messages.
  console.log = console.info = console.debug = console.error;
  // On Unix the engine also sends a signal. The end of our input says the same,
  // and leaves time to save tabs and end the browsers.
  process.on('SIGTERM', () => undefined);
  // On Unix, `process.stdout` blocks the program while a pipe is full.
  const output = process.platform === 'win32' ? process.stdout : new Socket({ fd: 1, readable: false, writable: true });
  const running = new Map<number, AbortController>();
  const questions = new Map<number, (open: boolean) => void>();
  const viewers = new Map<number, { task: number; buffered: number; viewer?: Viewer }>();
  let browsers: Browsers | undefined, asked = 0, ending = false;

  const channel = new Channel(process.stdin, output, {
    control: message => {
      const order = orders.parse(message);
      switch (order.do) {
        case 'start': {
          setUpFor(order.data);
          browsers = new Browsers(order, {
            conversation: (task, session) => new Promise(resolve => {
              questions.set(++asked, resolve);
              channel.control({ ask: asked, task, session });
            }),
            open: (task, open) => channel.control({ task, open }),
            requests: (task, requests) => channel.control({ task, requests }),
          });
          return;
        }
        case 'cancel': running.get(order.id)?.abort(); return;
        case 'ports': browsers?.setPorts(order.task, order.ports); return;
        case 'answer': questions.get(order.ask)?.(order.open); questions.delete(order.ask); return;
        case 'leave': leave(order.viewer); return;
        case 'drained': {
          const known = viewers.get(order.viewer);
          if (!known) return;
          known.buffered -= order.bytes;
          known.viewer?.drained();
          return;
        }
        default: void answer(order);
      }
    },
    text: (viewer, text) => viewers.get(viewer)?.viewer?.receive(text),
    end: () => void end(),
  });

  const leave = (viewer: number) => {
    const known = viewers.get(viewer);
    viewers.delete(viewer);
    if (known?.viewer) browsers?.leave(known.task, known.viewer);
  };

  const answer = async (order: Asked) => {
    const controller = new AbortController();
    running.set(order.id, controller);
    try {
      channel.control({ id: order.id, ok: (await perform(order, controller.signal)) ?? null });
    } catch (error) {
      if (!(error instanceof Failure) && !(error instanceof BrowserStartError) && !controller.signal.aborted) console.error(error);
      const code = error instanceof Failure ? error.code : error instanceof BrowserStartError ? 'browser-unavailable' : 'browser-failed';
      const message = error instanceof Error ? error.message.slice(0, 1000) : 'The browser failed.';
      channel.control({ id: order.id, error: { code, message } });
    } finally {
      running.delete(order.id);
    }
  };

  const perform = async (order: Asked, signal: AbortSignal): Promise<unknown> => {
    if (!browsers) throw new Error('The engine has not said where to keep anything');
    switch (order.do) {
      case 'state': return browsers.with(order.task, browser => { browser.setPorts(order.ports); return browser.state(); });
      case 'run': return browsers.with(order.task, async browser => {
        await Promise.race([browser.start(), aborted(signal)]);
        channel.control({ began: order.id });
        return browser.run(order.session, order.code, order.timeoutMs, signal);
      });
      case 'reset': return browsers.with(order.task, browser => browser.reset(order.session, signal));
      case 'close': return browsers.close(order.task);
      case 'view': {
        const { viewer: number } = order, known = { task: order.task, buffered: 0 } as { task: number; buffered: number; viewer?: Viewer };
        viewers.set(number, known);
        const link: Link = {
          text: text => { known.buffered += channel.text(number, text); },
          binary: parts => { known.buffered += channel.binary(number, parts); },
          get buffered() { return known.buffered; },
          end: () => channel.control({ ended: number }),
        };
        try {
          const viewer = await browsers.view(order.task, order.ports, link);
          known.viewer = viewer;
          // The engine gave up while Chromium's profile was being read.
          if (!viewers.has(number)) browsers.leave(order.task, viewer);
        } catch (error) {
          viewers.delete(number);
          throw error;
        }
        return null;
      }
    }
  };

  const end = async () => {
    if (ending) return;
    ending = true;
    setTimeout(() => process.exit(1), PATIENCE);
    for (const controller of running.values()) controller.abort();
    for (const resolve of questions.values()) resolve(false);
    await browsers?.closeAll().catch((error: unknown) => console.error(error));
    process.exit(0);
  };

  // A page can fail in ways nobody waits for. That is no reason to close the others.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void end());
  process.on('unhandledRejection', error => console.error('unexpected:', error));
  channel.control({ ready: process.versions.node });
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Failure('cancelled', 'Cancelled.')), { once: true }));
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined) serve();
else {
  const lifetime = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => lifetime.abort());
  void (command === 'setup' ? setUp(rest, lifetime.signal) : Promise.reject(new Error(`Unknown command: ${command}`)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
