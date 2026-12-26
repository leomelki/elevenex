import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { remoteClientSources } from '../../remote/runtime-sources';

/** Distribute only compiled service inputs. In Electron these can live inside
 * app.asar, so read through Node rather than invoking a local tar executable. */
export async function linuxSources() {
  const { clientId, modules, sources } = await remoteClientSources();
  const files = new Map<string, string>();
  modules.forEach((name, i) => files.set('client/' + name + '.js', sources[i]!));
  const dist = join(__dirname, '../..');
  const ws = dirname(require.resolve('ws'));
  const shared = dirname(require.resolve('@elevenex/shared'));
  const copy = async (directory: string, prefix: string, names: string[]) => {
    const texts = await Promise.all(names.map(name => readFile(join(directory, name), 'utf8')));
    names.forEach((name, i) => files.set('app/' + prefix + name, texts[i]!));
  };
  const javascript = async (path: string) => (await readdir(path)).filter(name => name.endsWith('.js')).sort();
  await copy(dist, '', [
    'backend/archive.js', 'backend/download.js', 'backend/release.js', 'remote/server-install.js', 'remote/validation.js',
    'connect/account.js', 'connect/hosting.js', 'connect/directory.js', 'connect/identity.js', 'connect/relay.js',
    'connect/linux/cli.js', 'connect/linux/bridge.js', 'connect/linux/store.js', 'connect/linux/enrollment.js',
  ]);
  await copy(shared, 'node_modules/@elevenex/shared/', await javascript(shared));
  await copy(ws, 'node_modules/ws/', ['index.js', 'LICENSE']);
  await copy(join(ws, 'lib'), 'node_modules/ws/lib/', await javascript(join(ws, 'lib')));
  const delimiter = 'EX11_CONNECT_' + clientId;
  const lines: string[] = [];
  const directories = new Set<string>();
  for (const [name, content] of files) {
    if (!/^[\w@./-]+$/.test(name) || name.includes('..') || content.includes(delimiter)) throw new Error('Invalid Connect module');
    const directory = posix.dirname(name);
    if (!directories.has(directory)) lines.push(`mkdir -p "$stage/${directory}"`);
    directories.add(directory);
    lines.push(`cat > "$stage/${name}" <<'${delimiter}'\n${content}\n${delimiter}`);
  }
  const script = lines.join('\n');
  return { clientId, script, appId: createHash('sha256').update(script).digest('hex') };
}
