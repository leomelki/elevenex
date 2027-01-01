import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export async function requireFile(path, description) {
  const file = await stat(path).catch(() => undefined);
  if (!file?.isFile() || !file.size) throw new Error(`Missing ${description} at ${path}`);
  return path;
}

export function run(command, args, { cwd, env, capture = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    });
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      // Build logs stream directly. Only tool queries such as nm need buffering.
      if (output.length + chunk.length > 32 * 1024 * 1024) {
        child.kill();
        reject(new Error(`Excessive output from ${command} ${args[0]}`));
      } else output += chunk;
    });
    child.once('error', error => reject(new Error(`Cannot run ${command} in ${cwd} (${error.message})`)));
    child.once('close', (code, signal) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`${command} ${args[0]} exited with ${signal ?? code}`));
    });
  });
}

export async function buildAssets({ root, env, run }) {
  // pnpm exposes its JS launcher even when PATH only contains a Windows .cmd shim.
  const pnpm = env.npm_execpath;
  if (!pnpm) throw new Error('Run the native build through pnpm phone:android or pnpm phone:ios');
  const executable = pnpm.endsWith('.exe');
  await run(executable ? pnpm : process.execPath, [...(executable ? [] : [pnpm]), 'phone:build'], { cwd: root, env });
}

export async function buildLibrary({ root, env, run }, target, directory, extension) {
  const cwd = join(root, 'apps/engine');
  console.log(`Building mobile for ${target}`);
  await run('cargo', ['build', '--locked', '--offline', '--release', '-p', 'mobile',
    '--target', target, '--target-dir', directory], { cwd, env });
  return requireFile(join(directory, target, 'release', `libelevenex_mobile.${extension}`), target);
}

export function verifySymbols(path, symbols, prefix) {
  const names = new Set(symbols);
  for (const name of ['create', 'send', 'next', 'free', 'close']) {
    const symbol = `${prefix}ex_mobile_${name}`;
    if (!names.has(symbol)) throw new Error(`Missing export ${symbol} in ${path}`);
  }
}
