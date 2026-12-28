/** What the engine decides for the program it starts. */
export interface Settings {
  /** Everything kept: profiles, tab lists, a downloaded Chromium. One host at a time uses it. */
  readonly data: string;
  /** Loopback ports of the engine itself. No page may reach them. */
  readonly ownPorts: readonly number[];
  /** For viewers on slow connections. Without it pages are shown as pictures. */
  readonly ffmpeg?: string;
  /** Libraries and fonts for a Linux that lacks some. */
  readonly runtime?: string;
  /** The engine, which starts Chromium for us where Linux makes that necessary. */
  readonly helper?: string;
}
