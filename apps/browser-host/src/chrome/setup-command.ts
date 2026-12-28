import { basename, dirname } from 'node:path';

let data = '';
/** Said once at the start; the messages that need it are made far from there. */
export function setUpFor(folder: string): void { data = folder; }

/** For people to paste. We run programs with argument lists only. */
export function setupCommand(system = false, folder = data, platform = process.platform, electron = !!process.versions['electron']): string {
  const args = [__filename, 'setup', '--data', folder, ...(system ? ['--system'] : [])];
  if (platform === 'win32') {
    const quote = (value: string) => "'" + value.replace(/'/g, "''") + "'";
    return `${electron ? "$env:ELECTRON_RUN_AS_NODE='1'; " : ''}& ${[process.execPath, ...args].map(quote).join(' ')}`;
  }
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  return `cd ${quote(dirname(__filename))} && ${system ? 'sudo -- ' : ''}${electron ? 'env ELECTRON_RUN_AS_NODE=1 ' : ''}${[process.execPath, basename(__filename), ...args.slice(1)].map(quote).join(' ')}`;
}
