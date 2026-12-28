/** What the engine decides for the program it starts. */
export interface Settings {
  /** Everything kept: profiles, tab lists, a downloaded Chromium. One host at a time uses it. */
  readonly data: string;
  /** Loopback ports of the engine itself. No page may reach them. */
  readonly ownPorts: readonly number[];
  /** For viewers on slow connections. Without it pages are shown as pictures. */
  readonly ffmpeg?: string;
}
