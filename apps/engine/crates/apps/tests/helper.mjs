// Speaks like a helper, without an app. What it does is the last word of the
// command it was given.
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

function send(size, middle, flag, bytes) {
  const header = Buffer.alloc(9);
  header.writeUInt32BE(size); header.writeUInt32BE(middle, 4); header[8] = flag;
  process.stdout.write(Buffer.concat([header, bytes ?? Buffer.alloc(0)]));
}
const tell = words => send(Buffer.byteLength(words), 0, 128, Buffer.from(words));
const receipt = (id, flag) => send(0, id, flag);
const act = process.argv.at(-1).replaceAll('"', '').split(' ').at(-1);
const say = words => process.stderr.write(words + '\n');

if (act === 'blocked' && !existsSync('ready')) { writeFileSync('ready', ''); tell('problem windows-session'); process.exit(1); }
if (act === 'broken') { tell('failed It is broken.'); process.exit(1); }
tell('started');
say(`run ${process.env.ELEVENEX_TASK_APP_RUN_ID}`);
if (act.startsWith('exit:')) { tell(`exited ${act.slice(5)}`); process.exit(0); }
if (act === 'crash') process.exit(9);
if (act !== 'hidden') tell('window');

let watching = false, sent = 0, shown = 0, scene = 0, whole = false, held = false;
function paint() {
  while (watching && !held && (sent - shown < 3 || act === 'eager') && sent < 1000) {
    const key = whole || !sent, fresh = !sent;
    if (fresh) scene++;
    whole = false; sent++;
    send(4, 640 << 16 | 480, Number(key) | (fresh ? 2 : 0), Buffer.from([1, 2, 3, sent & 255]));
    if (act === 'eager' && sent % 20 === 0) { setImmediate(paint); return; }
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const [id, order, ...rest] = line.split(' ');
  if (order === 'watch') { watching = true; sent = shown = scene = 0; whole = true; receipt(+id, 1); }
  else if (order === 'unwatch') { watching = false; receipt(+id, 1); }
  else if (order === 'shown') shown = +rest[0];
  else if (order === 'whole') whole = true;
  else if (order === 'still') act === 'hidden' ? receipt(+id, 0) : send(5, +id, 4, Buffer.from('a png'));
  else {
    say([order, ...rest].join(' '));
    // Moves have a scene, then x and y.
    if (order === 'down' && rest[1] === '666') { tell('screen waiting'); held = true; }
    receipt(+id, order === 'down' && rest[1] === '7' ? 3 : 1);
  }
  paint();
}
tell('exited 0');
