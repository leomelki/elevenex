import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readBackendRelease } from '../../apps/desktop/dist/backend/release.js';
import { linuxInstaller } from '../../apps/desktop/dist/connect/linux/bootstrap.js';

const dist = fileURLToPath(new URL('../../apps/desktop/dist/', import.meta.url));
const release = await readBackendRelease(dist);
const script = await linuxInstaller(release);
const directory = fileURLToPath(new URL('../../artifacts/connect-linux/', import.meta.url));
const filename = `elevenex-connect-${release.tag}.sh`;
const digest = createHash('sha256').update(script).digest('hex');
await mkdir(directory, { recursive: true });
await writeFile(join(directory, filename), script);
await writeFile(join(directory, filename + '.sha256'), `${digest}  ${filename}\n`);
console.log(join(directory, filename), digest);
