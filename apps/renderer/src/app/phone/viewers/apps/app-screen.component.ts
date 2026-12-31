import {
  ChangeDetectionStrategy, Component, DestroyRef, afterNextRender, computed, inject, input, signal, viewChild,
} from '@angular/core';
import {
  TASK_APP_PICTURE_LIMITS, taskAppShown, type TaskAppPicture, type TaskAppRefusal, type TaskAppRun, type TaskAppSight,
} from '@elevenex/shared';
import { H264Decoder } from '../../../media/h264-decoder';
import { refusalNotice, sightMessage } from '../../../task-apps/app-recovery';
import { IconComponent } from '../../../ui';
import { appEvents, type DisplayedScene, type ScreenInput } from '../screen/screen-input';
import { ViewerScreenComponent } from '../screen/viewer-screen.component';
import { ViewerSession } from '../viewer-session';
import { ViewerMemory } from '../viewer-memory';
import { ViewerSocket, type Interruption } from '../viewer-socket';

type Sight = TaskAppSight | 'unsupported' | 'paused' | 'broken' | 'lost' | 'busy';

@Component({
  selector: 'ex-phone-app-screen',
  imports: [ViewerScreenComponent, IconComponent],
  templateUrl: './app-screen.component.html',
  styleUrl: './app-screen.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppScreenComponent {
  readonly run = input.required<TaskAppRun>();
  private readonly session = inject(ViewerSession);
  protected readonly saved = inject(ViewerMemory).visit(this.session.hub);
  protected readonly zoom = signal(this.saved.zoom ?? 1);
  private readonly screen = viewChild.required(ViewerScreenComponent);
  private readonly place = { machine: this.session.hub.connection.machine()?.name ?? '', remote: true };
  private readonly sight = signal<Sight>('starting');
  private readonly detail = signal<string | null>(null);
  private readonly frame = signal<DisplayedScene | null>(null);
  protected readonly shown = computed(() => this.sight() === 'live' ? this.frame() : null);
  protected readonly controlling = signal(false);
  protected readonly refusal = signal<TaskAppRefusal | null>(null);
  protected readonly notice = computed(() => {
    const why = this.refusal();
    return why ? refusalNotice(why, this.place) : null;
  });
  protected readonly status = computed(() => {
    const sight = this.sight();
    switch (sight) {
      case 'unsupported': return { title: 'Video unavailable', body: 'This phone can’t decode H.264. You can still read output and manage the app.', again: false };
      case 'paused': return { title: 'Viewing paused', body: 'Reconnect when you’re ready.', again: true };
      case 'busy': return { title: 'Input interrupted', body: 'The connection fell behind. Check the app before continuing.', again: true };
      default: return sightMessage(sight === 'live' ? 'starting' : sight, this.detail(), this.run().name, this.place);
    }
  });
  // An idle app may never send another picture to flush the hardware decoder.
  private readonly decoder = new H264Decoder(TASK_APP_PICTURE_LIMITS, 'prefer-software');
  private socket?: ViewerSocket;
  private epoch = 0;
  private newest = 0;
  private scene = 0;
  private painted = 0;
  private firstPicture?: ReturnType<typeof setTimeout>;

  constructor() {
    afterNextRender(() => this.connect());
    const leave = () => this.release();
    window.addEventListener('blur', leave);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('blur', leave);
      this.close();
      this.decoder.destroy();
    });
  }

  protected connect(): void {
    this.close();
    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      this.sight.set('unsupported');
      return;
    }
    this.sight.set('starting');
    this.detail.set(null);
    this.newest = this.scene = this.painted = 0;
    try {
      this.socket = new ViewerSocket(this.session, { kind: 'app', runId: this.run().id },
        data => this.receive(data), reason => this.interrupted(reason));
      this.waitForPicture();
    } catch { this.interrupted('lost'); }
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data === 'string' && data.length > 16_384) throw new Error();
    const update = taskAppShown(typeof data === 'string' ? data : new Uint8Array(data));
    if (update.type === 'picture') {
      const picture = update.picture;
      if (picture.number <= this.newest || !picture.scene || picture.scene < this.scene) throw new Error();
      this.newest = picture.number;
      if (this.scene !== picture.scene) this.release();
      if (!this.socket?.live()) return;
      this.scene = picture.scene;
      void this.paint(picture, this.epoch);
    } else if (update.type === 'refused') {
      this.release();
      this.refusal.set(update.why);
    } else {
      this.sight.set(update.sight);
      this.detail.set(update.detail);
      if (update.sight === 'ended' || update.sight === 'failed') this.close();
      else if (update.sight !== 'live') this.hide();
      if (update.sight === 'live' || update.sight === 'starting') this.waitForPicture();
    }
  }

  private waitForPicture(): void {
    if (this.firstPicture || this.frame()) return;
    this.firstPicture = setTimeout(() => this.interrupted('timeout'), 15_000);
  }

  private stopWaiting(): void {
    clearTimeout(this.firstPicture);
    this.firstPicture = undefined;
  }

  private async paint(picture: TaskAppPicture, epoch: number): Promise<void> {
    let frame: VideoFrame | undefined;
    try {
      frame = await this.decoder.decode({ codec: 'avc1.42E02A', key: picture.key, data: picture.data,
        timestamp: picture.number, epoch: this.run().id });
      if (epoch !== this.epoch || !this.socket?.live() || picture.number <= this.painted || picture.scene !== this.scene) return;
      const { width, height, scene } = picture;
      if (frame.displayWidth !== width || frame.displayHeight !== height) throw new Error('Unexpected app size.');
      const key = String(scene);
      const old = this.frame();
      const changed = !old || old.key !== key || old.width !== width || old.height !== height;
      if (changed) this.release();
      if (!this.socket?.live() || epoch !== this.epoch) return;
      this.screen().paint(frame);
      this.stopWaiting();
      this.painted = picture.number;
      if (changed) this.frame.set({ key, width, height });
      this.socket.send({ seen: picture.number });
    } catch {
      if (epoch === this.epoch) this.interrupted('invalid');
    } finally { frame?.close(); }
  }

  protected control(): void {
    if (this.shown() && this.socket?.live()) {
      this.controlling.set(true);
      this.refusal.set(null);
    }
  }

  protected enlarge(): void {
    const next = this.zoom() === 1 ? 2 : this.zoom() === 2 ? 3 : 1;
    this.zoom.set(this.saved.zoom = next);
  }

  protected send({ scene, events, draft }: ScreenInput): void {
    if (this.shown() !== scene || this.scene !== Number(scene.key) || !this.controlling() || !this.socket?.live()) return;
    for (const event of events) {
      if (event.kind === 'release') { this.release(); return; }
      for (const input of appEvents(event)) if (!this.socket.send({ scene: Number(scene.key), input })) return;
    }
    // App input has no per-event success receipt. Keep the text if submission itself was interrupted.
    if (draft) this.screen().accepted(draft.text);
  }

  protected release(): void {
    if (!this.controlling()) return;
    this.controlling.set(false);
    this.socket?.send({ release: true });
  }

  private interrupted(reason: Interruption): void {
    this.close();
    this.sight.set(reason === 'invalid' ? 'broken' : reason === 'busy' || reason === 'paused' ? reason : 'lost');
  }

  private hide(): void {
    this.epoch++;
    this.stopWaiting();
    this.release();
    this.refusal.set(null);
    this.frame.set(null);
    this.screen().clear();
  }

  private close(): void {
    this.hide();
    this.socket?.close();
    this.socket = undefined;
    this.decoder.reset();
  }
}
