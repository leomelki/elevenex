import {
  readRegisteredPath,
  supplementWindowsPath,
} from '../config/windows-path.js';

/** Supplement the inherited Path without running the user's profiles twice. */
export class WindowsTerminalPath {
  private inFlight?: Promise<string>;

  constructor(private readonly read = readRegisteredPath) {}

  async supplement(env: NodeJS.ProcessEnv): Promise<void> {
    const registered = await (this.inFlight ??= this.read()
      .catch(() => '')
      .finally(() => {
        this.inFlight = undefined;
      }));
    if (registered) supplementWindowsPath(env, registered);
  }
}
