import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, gunzipSync, inflateRawSync, zstdCompressSync } from 'node:zlib';

/**
 * What the browser host needs from a machine, so that it needs nothing of it:
 * the official Node.js as it was signed, and on Linux every library that it and
 * Chromium link, down to the C library, with fonts for most of the world.
 *
 *   node scripts/browser-runtime.mjs <folder> [target …]   build
 *   node scripts/browser-runtime.mjs --check  [target …]   compare with what is published
 *
 * The same input gives the same file, so anybody can check one. It is published
 * once, as a release of its own, and every engine knows it by its checksum in
 * `browser-runtime.json`. After a change here: raise `RELEASE`, build, publish the
 * files under that tag, and commit the new `browser-runtime.json`. Raise `SNAPSHOT`
 * for security updates of the libraries.
 */
const RELEASE = 'browser-runtime-1';
const NODE = '24.22.3';
/** A day of Debian 13 that stays available for ever, and its lists of packages. */
const SNAPSHOT = '20261220T000000Z';
const targets = {
  'linux-x64': { node: 'linux-x64', digest: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2', debian: 'amd64', lists: ['be3d7d96a040eda0505c1808cccc67f183bbc05dff0842c50f88e6c396557412', '8239a8f862b79cc034eeae947d39b69c2de51f44492df5b976b98e4979cde439'] },
  'linux-arm64': { node: 'linux-arm64', digest: '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8', debian: 'arm64', lists: ['5b9a010e6730e4019e90fcb81c92ad59f061955890d691b7d111637d3f8d3dab', '6b3378e14f52c7561f36681ea45ff603de81fbb537cfba8b5ae153c4401ce6e5'] },
  'macos-x64': { node: 'darwin-x64', digest: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7' },
  'macos-arm64': { node: 'darwin-arm64', digest: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd' },
  'windows-x64': { node: 'win-x64', digest: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f' },
  'windows-arm64': { node: 'win-arm64', digest: 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14' },
};
/** What Chromium links. Everything that these need is found from here. */
const chromium = ['libglib-2.0.so.0', 'libgobject-2.0.so.0', 'libgio-2.0.so.0', 'libnspr4.so', 'libnss3.so', 'libnssutil3.so', 'libsmime3.so', 'libatk-1.0.so.0',
  'libatk-bridge-2.0.so.0', 'libatspi.so.0', 'libdbus-1.so.3', 'libcups.so.2', 'libexpat.so.1', 'libX11.so.6', 'libxcb.so.1', 'libXcomposite.so.1', 'libXdamage.so.1',
  'libXext.so.6', 'libXfixes.so.3', 'libXrandr.so.2', 'libxkbcommon.so.0', 'libgbm.so.1', 'libasound.so.2', 'libcairo.so.2', 'libpango-1.0.so.0', 'libudev.so.1',
  // Asked for by name while it runs.
  'libsoftokn3.so', 'libfreebl3.so', 'libfreeblpriv3.so', 'libnssckbi.so', 'libgcc_s.so.1'];
const packages = ['libc6', 'libstdc++6', 'libgcc-s1', 'libatomic1', 'libnss3', 'libnspr4', 'libglib2.0-0t64', 'libatk1.0-0t64', 'libatk-bridge2.0-0t64', 'libatspi2.0-0t64',
  'libdbus-1-3', 'libcups2t64', 'libexpat1', 'libx11-6', 'libxcb1', 'libxcomposite1', 'libxdamage1', 'libxext6', 'libxfixes3', 'libxrandr2', 'libxkbcommon0', 'libgbm1',
  'libasound2t64', 'libcairo2', 'libpango-1.0-0', 'libudev1', 'fonts-liberation', 'fonts-noto-color-emoji', 'fonts-droid-fallback', 'fonts-noto-core'];
/** Of more than two hundred in `fonts-noto-core`: what the other fonts cannot write. */
const unneeded = /^Noto(?!Sans(?:Thai|Lao|Khmer|Myanmar|Devanagari|Bengali|Gurmukhi|Gujarati|Oriya|Tamil|Telugu|Kannada|Malayalam|Sinhala|Ethiopic|Armenian|Georgian|Symbols2)-Regular|ColorEmoji)/;
/** The fonts of the machine come first. */
const fontsConf = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>/usr/share/fonts</dir>
  <dir>/usr/local/share/fonts</dir>
  <dir prefix="xdg">fonts</dir>
  <dir prefix="relative">fonts</dir>
  <cachedir prefix="xdg">fontconfig</cachedir>
  <alias><family>sans-serif</family><prefer><family>Liberation Sans</family><family>Droid Sans Fallback</family></prefer></alias>
  <alias><family>serif</family><prefer><family>Liberation Serif</family><family>Droid Sans Fallback</family></prefer></alias>
  <alias><family>monospace</family><prefer><family>Liberation Mono</family><family>Droid Sans Fallback</family></prefer></alias>
  <alias><family>emoji</family><prefer><family>Noto Color Emoji</family></prefer></alias>
</fontconfig>
`;

const newer = new Intl.Collator('en', { numeric: true });
const sum = bytes => createHash('sha256').update(bytes).digest('hex');

async function download(url, digest) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok) throw new Error(`${url} answers ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (sum(bytes) !== digest) throw new Error(`${url} has the wrong checksum`);
      return bytes;
    } catch (error) { if (attempt === 4) throw error; }
  }
}

function unxz(bytes) {
  const { status, stdout, error } = spawnSync('xz', ['-dc'], { input: bytes, maxBuffer: 1 << 30 });
  if (status !== 0) throw error ?? new Error('xz failed');
  return stdout;
}

/** The files and links of a tar. */
function* untar(tar) {
  let long;
  for (let at = 0; at + 512 <= tar.length && tar[at];) {
    const text = (from, length) => tar.subarray(at + from, at + from + length).toString().replace(/\0.*$/s, '');
    const size = parseInt(text(124, 12), 8) || 0, type = text(156, 1), content = tar.subarray(at + 512, at + 512 + size);
    const name = long ?? (text(345, 155) ? text(345, 155) + '/' : '') + text(0, 100);
    long = type === 'L' ? content.toString().replace(/\0.*$/s, '') : undefined;
    if (type === '0' || type === '') yield { name, content };
    else if (type === '2') yield { name, link: text(157, 100) };
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

/** One file of a zip. */
function unzip(zip, name) {
  for (let at = zip.lastIndexOf('PK\x01\x02', undefined, 'latin1'); at >= 0; at = zip.lastIndexOf('PK\x01\x02', at - 1, 'latin1')) {
    const length = zip.readUInt16LE(at + 28);
    if (zip.toString('utf8', at + 46, at + 46 + length) !== name) continue;
    const packed = zip.readUInt32LE(at + 20), start = zip.readUInt32LE(at + 42), content = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
    return inflateRawSync(zip.subarray(content, content + packed));
  }
  throw new Error(`There is no ${name}`);
}

function tar(files) {
  const parts = [];
  for (const [name, { content = Buffer.alloc(0), link, program }] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) {
    const head = Buffer.alloc(512);
    if (name.length > 100) throw new Error(`The name is too long: ${name}`);
    head.write(name, 0);
    head.write(`000${program ? 755 : 644}\0`, 100);
    head.write('0000000\0' + '0000000\0' + content.length.toString(8).padStart(11, '0') + '\0' + '0'.repeat(11) + '\0' + ' '.repeat(8) + (link ? '2' : '0') + (link ?? ''), 108);
    head.write('ustar\x0000', 257, 'latin1');
    head.write(head.reduce((all, byte) => all + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    parts.push(head, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** The libraries that a program or library names. */
function linked(elf) {
  const at = Number(elf.readBigUInt64LE(32)), size = elf.readUInt16LE(54), found = [], heads = [];
  for (let index = 0; index < elf.readUInt16LE(56); index++) {
    const head = at + index * size, number = from => Number(elf.readBigUInt64LE(head + from));
    heads.push({ type: elf.readUInt32LE(head), offset: number(8), address: number(16), size: number(32) });
  }
  const dynamic = heads.find(head => head.type === 2);
  if (!dynamic) return found;
  let strings = 0;
  for (let entry = dynamic.offset; entry < dynamic.offset + dynamic.size; entry += 16) {
    const tag = Number(elf.readBigInt64LE(entry)), value = Number(elf.readBigUInt64LE(entry + 8));
    if (tag === 1) found.push(value);
    if (tag === 5) { const head = heads.find(head => head.type === 1 && value >= head.address && value < head.address + head.size); strings = value - head.address + head.offset; }
  }
  return found.map(name => elf.toString('latin1', strings + name, elf.indexOf(0, strings + name)));
}

/** Everything that `roots` need, from Debian packages, with the terms they come under. */
async function libraries({ debian, lists }, roots) {
  const index = new Map();
  for (const [archive, suite, digest] of [['debian', 'trixie', lists[0]], ['debian-security', 'trixie-security', lists[1]]]) {
    const base = `https://snapshot.debian.org/archive/${archive}/${SNAPSHOT}/`;
    const list = unxz(await download(`${base}dists/${suite}/main/binary-${debian}/Packages.xz`, digest)).toString();
    for (const block of list.split('\n\n')) {
      const field = name => new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1];
      const name = field('Package'), version = field('Version');
      // Either archive may have the newer one.
      if (!name || index.has(name) && newer.compare(index.get(name).version, version) >= 0) continue;
      index.set(name, { version, url: base + field('Filename'), digest: field('SHA256'), depends: field('Depends') ?? '' });
    }
  }
  const names = new Set(packages);
  for (const name of names) for (const depend of (index.get(name)?.depends ?? '').split(/\s*,\s*/)) {
    const library = /^(?:lib|zlib)[^\s(|:]+/.exec(depend)?.[0];
    if (library && index.has(library)) names.add(library);
  }
  const found = new Map(), terms = new Map(), files = new Map();
  await Promise.all([...names].map(async name => {
    const entry = index.get(name);
    if (!entry) throw new Error(`Debian has no ${name}`);
    const deb = await download(entry.url, entry.digest);
    for (let at = 8; at < deb.length;) {
      const member = deb.toString('latin1', at, at + 16).trim(), size = Number(deb.toString('latin1', at + 48, at + 58)), content = deb.subarray(at + 60, at + 60 + size);
      at += 60 + size + size % 2;
      if (!member.startsWith('data.tar')) continue;
      for (const file of untar(unxz(content))) {
        const short = basename(file.name);
        if (/^\.\/usr\/lib\/[^/]+\/(?:nss\/)?[^/]+\.so(?:\.[^/]*)?$/.test(file.name)) found.set(short, { ...file, from: name });
        else if (/\.(?:ttf|otf)$/.test(short) && !unneeded.test(short) && file.content) files.set('fonts/' + short, { content: file.content });
        if (file.name.endsWith('/copyright') && file.content) terms.set(name, file.content);
      }
    }
  }));
  const wanted = new Set(roots), used = new Set(packages.filter(name => name.startsWith('fonts-')));
  for (const name of wanted) {
    let library = found.get(name);
    if (library?.link) library = found.get(posix.basename(library.link));
    if (!library?.content) throw new Error(`No package has ${name}`);
    used.add(library.from);
    // Under the name that is asked for.
    files.set('lib/' + name, { content: library.content, program: name.startsWith('ld-linux') });
    for (const other of linked(library.content)) wanted.add(other);
  }
  for (const name of used) if (terms.has(name)) files.set(`licenses/${name}`, { content: terms.get(name) });
  files.set('licenses/SOURCE', { content: Buffer.from(`The libraries and fonts are files of Debian 13 as of ${SNAPSHOT}. Their sources: https://snapshot.debian.org/archive/debian/${SNAPSHOT}/\n${[...used].sort().map(name => index.get(name).url).join('\n')}\n`) });
  files.set('fonts.conf', { content: Buffer.from(fontsConf) });
  return files;
}

async function build(target) {
  const recipe = targets[target], name = `node-v${NODE}-${recipe.node}`, windows = target.startsWith('windows');
  const archive = await download(`https://nodejs.org/dist/v${NODE}/${name}.${windows ? 'zip' : 'tar.gz'}`, recipe.digest);
  const unpacked = windows ? undefined : new Map([...untar(gunzipSync(archive))].map(file => [file.name, file.content]));
  const take = path => unpacked ? unpacked.get(`${name}/${path}`) : unzip(archive, `${name}/${path}`);
  const node = take(windows ? 'node.exe' : 'bin/node');
  const files = recipe.debian ? await libraries(recipe, [...chromium, ...linked(node)]) : new Map();
  files.set(windows ? 'node.exe' : 'node', { content: node, program: true });
  files.set('licenses/node', { content: take('LICENSE') });
  return zstdCompressSync(tar(files), { params: { [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_windowLog]: 23, [constants.ZSTD_c_enableLongDistanceMatching]: 1, [constants.ZSTD_c_checksumFlag]: 1 } });
}

const list = fileURLToPath(new URL('browser-runtime.json', import.meta.url));
const [first, ...chosen] = process.argv.slice(2), check = first === '--check';
if (!first) throw new Error('Use: browser-runtime.mjs <folder> | --check [target …]');
const known = JSON.parse(await readFile(list, 'utf8').catch(() => '{}'));
if (!check) await mkdir(resolve(first), { recursive: true });
for (const target of chosen.length ? chosen : Object.keys(targets)) {
  const packed = await build(target), digest = sum(packed), file = `elevenex-${RELEASE}-${target}.tar.zst`;
  console.log(target, (packed.length / 1e6).toFixed(1) + ' MB', digest);
  if (check && known[target]?.digest !== digest) { console.error(`${target} is not what is published.`); process.exitCode = 1; }
  if (!check) {
    await writeFile(join(first, file), packed);
    known[target] = { url: `https://github.com/leomelki/elevenex/releases/download/${RELEASE}/${file}`, digest };
  }
}
if (!check) await writeFile(list, JSON.stringify(known, null, 2) + '\n');
