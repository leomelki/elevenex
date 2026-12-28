import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const VERSION = '1.2.5';
const DIGEST = 'a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4';
const SOURCES = [
  `https://musl.libc.org/releases/musl-${VERSION}.tar.gz`,
  `https://git.musl-libc.org/cgit/musl/snapshot/musl-${VERSION}.tar.gz`,
];

/**
 * An engine for Linux servers is one file without libraries, so it runs on every
 * distribution. Rust brings musl and a linker for that. SQLite also needs the
 * headers of musl, and any clang can compile it with them: on Windows, macOS and
 * Linux, for both processors.
 */
export async function muslEnvironment(cache, arch) {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  const sysroot = await headers(cache, cpu), triple = `${cpu}-unknown-linux-musl`;
  const variable = triple.replaceAll('-', '_');
  return {
    triple,
    env: {
      [`CC_${variable}`]: await clang(),
      [`AR_${variable}`]: await archiver(),
      [`CFLAGS_${variable}`]: `--target=${cpu}-linux-musl --sysroot=${sysroot.replaceAll('\\', '/')}`,
      [`CARGO_TARGET_${variable.toUpperCase()}_LINKER`]: 'rust-lld',
      [`CARGO_TARGET_${variable.toUpperCase()}_RUSTFLAGS`]: '-C link-self-contained=yes -C linker-flavor=ld.lld',
    },
  };
}

async function clang() {
  const known = process.env['ELEVENEX_CLANG'] ?? 'clang';
  try { await execute(known, ['--version'], { windowsHide: true }); return known; }
  catch { throw new Error('An engine for Linux needs clang. Install LLVM, or name its clang in ELEVENEX_CLANG.'); }
}

/** Of the system or of the Rust toolchain; any `ar` that knows ELF. */
async function archiver() {
  for (const name of ['llvm-ar', 'ar']) {
    try { await execute(name, ['--version'], { windowsHide: true }); return name; } catch { /* Try the next. */ }
  }
  throw new Error('An engine for Linux needs llvm-ar, which comes with LLVM.');
}

async function headers(cache, cpu) {
  const sysroot = join(cache, `musl-${VERSION}-${cpu}`), include = join(sysroot, 'usr/include');
  if (await access(sysroot).then(() => true, () => false)) return sysroot;
  await mkdir(cache, { recursive: true });
  const work = await mkdtemp(join(cache, '.musl-'));
  try {
    await writeFile(join(work, 'musl.tar.gz'), await source());
    // A relative name: GNU tar takes C: for a computer.
    await execute('tar', ['-xzf', 'musl.tar.gz'], { cwd: work, windowsHide: true });
    const musl = join(work, `musl-${VERSION}`), stage = join(work, 'sysroot'), to = join(stage, 'usr/include');
    // As `make install-headers` does it.
    await cp(join(musl, 'include'), to, { recursive: true });
    for (const from of ['arch/generic/bits', `arch/${cpu}/bits`]) await cp(join(musl, from), join(to, 'bits'), { recursive: true });
    const read = name => readFile(join(musl, name), 'utf8');
    const types = await read(`arch/${cpu}/bits/alltypes.h.in`) + await read('include/alltypes.h.in');
    await writeFile(join(to, 'bits/alltypes.h'), types
      .replace(/^TYPEDEF (.*) ([^ ]*);$/gm, once('$2', 'typedef $1 $2;'))
      .replace(/^STRUCT +([^ ]*) (.*);$/gm, once('struct_$1', 'struct $1 $2;'))
      .replace(/^UNION +([^ ]*) (.*);$/gm, once('union_$1', 'union $1 $2;')));
    const calls = await read(`arch/${cpu}/bits/syscall.h.in`);
    await writeFile(join(to, 'bits/syscall.h'), calls + calls.replace(/^.*?__NR_(.*)$/gm, '#define SYS_$1').replace(/^(?!#define SYS_).*$/gm, ''));
    for (const name of await readdir(join(to, 'bits'))) if (name.endsWith('.in')) await rm(join(to, 'bits', name));
    await rename(stage, sysroot).catch(async error => { if (!await access(include).then(() => true, () => false)) throw error; });
    return sysroot;
  } finally { await rm(work, { recursive: true, force: true }); }
}

const once = (name, line) => `#if defined(__NEED_${name}) && !defined(__DEFINED_${name})\n${line}\n#define __DEFINED_${name}\n#endif\n`;

async function source() {
  let failed;
  for (const url of SOURCES) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== DIGEST) throw new Error('unexpected contents');
      return bytes;
    } catch (error) { failed = error; }
  }
  throw new Error(`The headers of musl could not be downloaded: ${failed.message}`);
}
