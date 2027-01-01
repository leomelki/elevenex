import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

/**
 * The engine's tests, like `cargo test --workspace`, but several test programs at
 * a time. Each mostly waits for processes and files, so one after the other they
 * leave a computer idle. Prints one line for each, and everything a failed one said.
 *   node scripts/engine-test.mjs [cargo arguments, such as -p session]
 */
const engine = fileURLToPath(new URL('../apps/engine/', import.meta.url));
const args = process.argv.slice(2);
const limit = 10 * 60_000;

async function build() {
  const cargo = spawn('cargo', ['test', '--no-run', '--message-format=json-render-diagnostics', ...(args.length ? args : ['--workspace'])],
    { cwd: engine, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve, reject) => { cargo.once('error', reject); cargo.once('close', resolve); });
  const programs = [];
  for await (const line of createInterface(cargo.stdout)) {
    const message = JSON.parse(line);
    if (message.reason === 'compiler-artifact' && message.profile.test && message.executable)
      programs.push({ path: message.executable, folder: dirname(message.manifest_path), name: `${basename(dirname(message.manifest_path))}/${message.target.name}` });
  }
  if (await ended !== 0) throw new Error('The tests could not be compiled.');
  return programs;
}

function run({ path, folder, name }) {
  return new Promise((resolve, reject) => {
    const started = performance.now(), said = [];
    const child = spawn(path, [], { cwd: folder, env: { ...process.env, CARGO_MANIFEST_DIR: folder }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => { said.push('\nIt did not end in time.\n'); child.kill('SIGKILL'); }, limit);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => said.push(bytes));
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      const text = said.join(''), passed = [...text.matchAll(/^test .+ \.\.\. ok$/gm)].length;
      console.log(`${code === 0 ? 'ok    ' : 'FAILED'} ${name.padEnd(28)} ${String(passed).padStart(4)} passed ${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s`);
      resolve({ name, passed, text, failed: code !== 0 });
    });
  });
}

const programs = await build(), results = [], began = performance.now();
// PR runners share a host. Limit the number of independently threaded suites
// there without slowing the default local run.
const lanes = Number(process.env.ELEVENEX_TEST_LANES ?? Math.max(3, Math.ceil(availableParallelism() / 3)));
if (!Number.isSafeInteger(lanes) || lanes < 1) throw new Error('Expected a positive ELEVENEX_TEST_LANES');
console.log(`\n${programs.length} test programs, ${lanes} at a time`);
await Promise.all(Array.from({ length: lanes }, async () => {
  for (let next = programs.shift(); next; next = programs.shift()) results.push(await run(next));
}));
const failed = results.filter(result => result.failed);
for (const { name, text } of failed) console.log(`\n${process.env['GITHUB_ACTIONS'] ? '::error::' : ''}${name} failed\n${text}`);
console.log(`\n${results.reduce((sum, { passed }) => sum + passed, 0)} tests passed, ${failed.length} of ${results.length} programs failed, ${((performance.now() - began) / 1000).toFixed(0)} s`);
process.exitCode = failed.length || !results.length ? 1 : 0;
