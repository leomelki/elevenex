import { H264Decoder } from '../../../media/h264-decoder';
import { browserFrameSize } from '../../../task-browser/browser-frame';
import type { ScreenSize } from '../screen/screen-input';
import type { BrowserLink } from './browser-link';
import type { Jpeg, Video } from './browser-wire';

interface Presentation extends ScreenSize {
  readonly tabId: string;
  readonly displayEpoch?: number;
  current(): boolean;
  paint(frame: VideoFrame | ImageBitmap): void;
  failed(): void;
}

/** One tab, generation, viewport and display epoch. A different presentation gets a fresh pipeline. */
export class BrowserDisplay {
  private readonly life = new AbortController();
  private readonly decoder = new H264Decoder();
  private subscription?: string;
  private epoch?: string;
  private deadline?: ReturnType<typeof setTimeout>;
  private pending?: ReturnType<typeof setTimeout>;
  private received = 0;
  private painted = 0;
  private after = 0;
  private failures = 0;

  constructor(private readonly link: BrowserLink, private readonly view: Presentation) {}

  start(video: boolean): void {
    this.deadline = setTimeout(() => this.fail(), 15_000);
    if (!video || typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      void this.jpeg();
      return;
    }
    const subscription = this.subscription = crypto.randomUUID();
    this.pending = setTimeout(() => this.fallback(subscription), 4500);
    void this.link.startVideo(this.view.tabId, subscription).catch(() => this.fallback(subscription));
  }

  private live(): boolean { return !this.life.signal.aborted && this.view.current(); }

  private fail(): void {
    if (!this.live()) return;
    this.close();
    this.view.failed();
  }

  private matches(frame: Video | Jpeg): boolean {
    return this.view.width === frame.width && this.view.height === frame.height &&
      (this.view.displayEpoch === undefined || frame.displayEpoch === this.view.displayEpoch);
  }

  async picture(frame: Video): Promise<void> {
    const { subscription, sequence, tabId } = frame;
    if (!this.live() || subscription !== this.subscription || tabId !== this.view.tabId || sequence <= this.received) return;
    this.received = sequence;
    if (!this.matches(frame)) { this.fallback(subscription); return; }
    this.epoch = frame.video.epoch;
    let decoded: VideoFrame | undefined;
    try {
      decoded = await this.decoder.decode(frame.video);
      if (subscription !== this.subscription || !this.live() || sequence <= this.painted || frame.video.epoch !== this.epoch) return;
      this.view.paint(decoded);
      this.painted = sequence;
      clearTimeout(this.deadline);
      clearTimeout(this.pending);
      this.link.video(tabId, subscription, 'ack', sequence);
    } catch { if (frame.video.epoch === this.epoch) this.fallback(subscription); }
    finally { decoded?.close(); }
  }

  fallback(subscription: string): void {
    if (!this.live() || this.subscription !== subscription) return;
    this.stopVideo();
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.fail(), 15_000);
    // Let the host's previous frame waiter unwind. JPEG is a one-at-a-time pull protocol.
    this.pending = setTimeout(() => void this.jpeg(), 120);
  }

  private async jpeg(): Promise<void> {
    if (!this.live()) return;
    let bitmap: ImageBitmap | undefined;
    let decoding = false;
    try {
      const frame = await this.link.frame(this.view.tabId, this.after, this.life.signal);
      if (!this.live()) return;
      if (!frame) {
        this.pending = setTimeout(() => void this.jpeg(), 250);
        return;
      }
      this.after = frame.sequence;
      if (!this.matches(frame)) {
        // A picture from the preceding layout can still be queued on the host.
        if (++this.failures > 2) this.fail();
        else this.pending = setTimeout(() => void this.jpeg(), 120);
        return;
      }
      decoding = true;
      const dimensions = browserFrameSize(frame.data);
      if (!dimensions) throw new Error('Invalid browser picture.');
      bitmap = await createImageBitmap(new Blob([frame.data.slice().buffer], { type: 'image/jpeg' }));
      if (!this.live()) return;
      if (bitmap.width !== dimensions.width || bitmap.height !== dimensions.height) throw new Error('Unexpected image size.');
      this.view.paint(bitmap);
      clearTimeout(this.deadline);
      this.failures = 0;
      void this.jpeg();
    } catch {
      if (!this.live()) return;
      if (!decoding && this.failures++ === 0) this.pending = setTimeout(() => void this.jpeg(), 250);
      else this.fail();
    } finally { bitmap?.close(); }
  }

  private stopVideo(): void {
    const subscription = this.subscription;
    this.subscription = undefined;
    clearTimeout(this.pending);
    this.decoder.reset();
    if (subscription) this.link.video(this.view.tabId, subscription, 'stop', this.painted);
  }

  close(): void {
    if (this.life.signal.aborted) return;
    this.life.abort();
    clearTimeout(this.deadline);
    this.stopVideo();
    this.decoder.destroy();
  }
}
