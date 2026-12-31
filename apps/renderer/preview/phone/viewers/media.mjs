import { BrowserWindow } from 'electron';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const ffmpeg = createRequire(new URL('../../../../browser-host/package.json', import.meta.url))('ffmpeg-static');

async function encode(jpeg) {
  const child = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
    '-frames:v', '1', '-c:v', 'libx264', '-threads', '1', '-profile:v', 'baseline', '-level:v', '4.2',
    '-pix_fmt', 'yuv420p', '-tune', 'zerolatency', '-f', 'h264', 'pipe:1'], { windowsHide: true });
  const chunks = [];
  const timer = setTimeout(() => child.kill(), 10000);
  child.stdout.on('data', chunk => chunks.push(chunk));
  let detail = '';
  child.stderr.on('data', chunk => { detail = (detail + chunk.toString()).slice(-1024); });
  child.stdin.on('error', () => undefined);
  try {
    const exit = once(child, 'close');
    child.stdin.end(jpeg);
    if ((await exit)[0] !== 0) throw new Error('Could not encode ' + jpeg.length + ' bytes of sample video. ' + detail);
    return Buffer.concat(chunks).toString('base64');
  } finally { clearTimeout(timer); child.kill(); }
}

// A disposable offline page captured outside the phone. No data leaves this window.
export async function media() {
  const width = 720, height = 936;
  const source = new BrowserWindow({ show: false, width, height, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, zoomFactor: 2 } });
  try {
    const markup = `<!doctype html><meta charset="utf-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-cHJldmlldw=='">
      <style nonce="cHJldmlldw==">
        * {box-sizing:border-box} body{margin:0;padding:20px;overflow:hidden;color:#192342;background:#fff;font:15px/1.5 system-ui}
        header,section,footer{display:flex;align-items:center;justify-content:space-between}
        header{font-size:17px;font-weight:650}small{color:#646984;font:13px system-ui}
        h1{font-size:26px;margin:26px 0 0;letter-spacing:-.7px}p{margin:4px 0 20px;color:#646984}
        main{border-radius:16px;background:#eff2fd;padding:18px;margin:20px 0}section+section{padding-top:12px}
        footer{border-top:1px solid #dce1f6;margin-top:16px;padding-top:12px;font-weight:bold}
        button{display:block;width:100%;border:0;border-radius:12px;height:48px;color:white;font:600 16px system-ui;background:#4559ba}
        aside{margin-top:16px;color:#287651;text-align:center}i{color:#4559ba;font-style:normal}
      </style>
      <header><span><i>◈</i> Atlas Market</span><small>Order #8391</small></header>
      <h1>Review your order</h1><p>Two items · Standard delivery</p>
      <main>
        <section><span>Canvas bag</span><strong>$28.00</strong></section>
        <section><span>Travel notebook</span><strong>$12.00</strong></section>
        <section><span>Shipping</span><strong>Free</strong></section>
        <footer><span>Total</span><strong>$40.00</strong></footer>
      </main>
      <button>Review payment</button><aside>✓ Saved for checkout</aside>`;
    await source.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(markup));
    const painted = once(source.webContents, 'paint', { signal: globalThis.AbortSignal.timeout(6000) });
    source.webContents.invalidate();
    await painted;
    const pixels = await source.webContents.capturePage();
    const page = pixels.resize({ width, height, quality: 'best' });
    const jpeg = page.toJPEG(92);
    return { width, height, png: page.toPNG().toString('base64'), h264: await encode(jpeg) };
  } finally { source.destroy(); }
}
