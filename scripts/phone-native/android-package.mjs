import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifySymbols } from './build.mjs';

const machines = { 'arm64-v8a': 'AArch64', x86_64: 'Advanced Micro Devices X86-64' };

export function checkElf(abi, library, output) {
  const file = `${abi}/libelevenex_${library}.so`;
  const lines = output.trim().split(/\r?\n/).map(line => line.trim());
  if (!lines.some(line => line.startsWith('Machine:') && line.endsWith(machines[abi]))) {
    throw new Error(`Wrong architecture for ${file}`);
  }
  const loads = lines.filter(line => line.startsWith('LOAD '));
  if (!loads.length || !loads.every(line => Number(line.split(/\s+/).at(-1)) >= 16384)) {
    throw new Error(`Expected 16 KB LOAD alignment in ${file}`);
  }
  const symbols = lines.filter(line => /\bFUNC\s+GLOBAL\s+DEFAULT\s+\d+\s+/.test(line))
    .map(line => line.split(/\s+/).at(-1));
  if (library === 'mobile') {
    verifySymbols(file, symbols, '');
  } else {
    if (!lines.some(line => line.includes('(NEEDED)') && line.endsWith('[libelevenex_mobile.so]'))) {
      throw new Error(`Expected a dependency on libelevenex_mobile.so by basename in ${file}`);
    }
    for (const method of ['create', 'send', 'next', 'close']) {
      if (!symbols.includes('Java_app_elevenex_phone_NativeMobile_' + method)) {
        throw new Error(`Missing JNI method ${method} in ${file}`);
      }
    }
  }
}

// Inspect the libraries that actually shipped, including any Gradle stripping.
export async function checkPackage({ env, run }, { jar, readelf }, archive, prefix, expectedIndex) {
  const cwd = await mkdtemp(join(tmpdir(), 'elevenex-libs-'));
  try {
    const files = Object.keys(machines).flatMap(abi => ['mobile', 'jni'].map(library => ({
      abi, library, path: `${prefix}lib/${abi}/libelevenex_${library}.so`,
    })));
    await run(jar, ['xf', archive, ...files.map(file => file.path)], { cwd, env });
    for (const { abi, library, path } of files) {
      const output = await run(readelf, ['-hlWd', '--dyn-syms', path], { cwd, env, capture: true });
      checkElf(abi, library, output);
      if (expectedIndex && library === 'mobile' && !(await readFile(join(cwd, path))).includes(expectedIndex)) {
        throw new Error(`Missing current phone entry in ${path}`);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
