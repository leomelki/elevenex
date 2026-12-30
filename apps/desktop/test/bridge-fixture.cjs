// The other end of a link, as `elevenex-engine bridge` behaves, for tests without
// the engine. As a program it is told the port of an HTTP server in its first line.
const { connect } = require('node:net');
const [NEWS, ORDER, OPEN, OPENED, DATA, END, CLOSE, CREDIT, ARRIVED, PING, PONG] = Array(11).keys();

/** @param targets connects to what a channel names, or returns nothing. */
function bridge(input, output, targets, heard = () => undefined) {
  const channels = new Map();
  let rest = Buffer.alloc(0);
  const send = (kind, id, body = Buffer.alloc(0)) => {
    const head = Buffer.alloc(9);
    head[0] = kind; head.writeUInt32BE(id, 1); head.writeUInt32BE(body.length, 5);
    if (!output.destroyed) output.write(Buffer.concat([head, body]));
  };
  const number = value => { const body = Buffer.alloc(4); body.writeUInt32BE(value); return body; };
  const frame = (kind, id, body) => {
    heard(kind, id, body);
    const channel = channels.get(id);
    if (kind === OPEN) {
      const socket = targets(body.toString());
      if (!socket) { send(CLOSE, id); return; }
      channels.set(id, socket);
      socket.once('connect', () => send(OPENED, id)).on('data', bytes => {
        for (let at = 0; at < bytes.length; at += 65536) send(DATA, id, bytes.subarray(at, at + 65536));
      }).once('end', () => send(END, id)).once('error', () => undefined).once('close', failed => { if (failed) send(CLOSE, id); });
    } else if (kind === DATA) {
      send(ARRIVED, 0, number(body.length));
      channel?.write(body, () => send(CREDIT, id, number(body.length)));
    } else if (kind === END) channel?.end();
    else if (kind === CLOSE) { channels.delete(id); channel?.destroy(); }
    else if (kind === PING) send(PONG, 0, body);
  };
  input.on('data', bytes => {
    rest = Buffer.concat([rest, bytes]);
    while (rest.length >= 9 && rest.length >= 9 + rest.readUInt32BE(5)) {
      const end = 9 + rest.readUInt32BE(5), current = rest;
      rest = rest.subarray(end);
      frame(current[0], current.readUInt32BE(1), current.subarray(9, end));
    }
  });
  const close = () => { for (const socket of channels.values()) socket.destroy(); };
  input.once('close', close).once('end', close);
  return { news: news => send(NEWS, 0, Buffer.from(JSON.stringify(news))), send };
}
module.exports = { bridge, ORDER, PING };

if (require.main === module) {
  let line = Buffer.alloc(0);
  process.stdin.on('data', function first(bytes) {
    line = Buffer.concat([line, bytes]);
    const end = line.indexOf(10);
    if (end < 0) return;
    process.stdin.off('data', first).pause();
    const { port, key } = JSON.parse(line.subarray(0, end));
    const { news } = bridge(process.stdin, process.stdout, target => {
      const [kind, address] = target.split(' ');
      return connect({ port: kind === 'engine' ? port : Number(address.split(':').at(-1)), host: '127.0.0.1', allowHalfOpen: true });
    });
    process.stdin.unshift(line.subarray(end + 1));
    process.stdin.resume();
    process.stdin.once('end', () => process.exit(0));
    news({ news: 'ready', protocol: 1, version: 'a'.repeat(40), background: false, told: key });
  });
}
