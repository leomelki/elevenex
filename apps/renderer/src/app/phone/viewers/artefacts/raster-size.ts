import { safeArtefactImageUrl } from '../../../artefacts';
import { browserFrameSize } from '../../../task-browser/browser-frame';

/** The compressed byte limit alone cannot bound the decoded picture. Use the same allocation
 * ceiling as the JPEG viewer and inspect just the header before handing data to an img. */
export function fitsImageBudget(url: string): boolean {
  if (!safeArtefactImageUrl(url)) return false;
  const start = url.indexOf(',') + 1;
  if (url.startsWith('data:image/jpeg;')) {
    // SOF may follow metadata. browserFrameSize scans the first 64 KiB plus one JPEG segment.
    const head = atob(url.slice(start, start + 174_764));
    return !!browserFrameSize(Uint8Array.from(head, c => c.charCodeAt(0)));
  }
  const header = atob(url.slice(start, start + 40));
  const view = new DataView(Uint8Array.from(header, c => c.charCodeAt(0)).buffer);
  const fits = (width: number, height: number) => width > 0 && height > 0 &&
    width <= 4096 && height <= 4096 && width * height <= 8_000_000;
  if (url.startsWith('data:image/png;')) {
    return header.length >= 24 && header.startsWith('\x89PNG\r\n\x1a\n') && header.slice(12, 16) === 'IHDR' &&
      fits(view.getUint32(16), view.getUint32(20));
  }
  if (url.startsWith('data:image/gif;')) {
    return header.length >= 10 && /^GIF8[79]a/.test(header) && fits(view.getUint16(6, true), view.getUint16(8, true));
  }
  if (header.length < 30 || !header.startsWith('RIFF') || header.slice(8, 12) !== 'WEBP') return false;
  // Extended WebP stores two 24-bit canvas sizes. A simple file starts with the VP8 or VP8L frame.
  switch (header.slice(12, 16)) {
    case 'VP8X': return fits((view.getUint32(24, true) & 0xffffff) + 1, (view.getUint32(26, true) >>> 8) + 1);
    case 'VP8L': {
      const sizes = view.getUint32(21, true);
      return view.getUint8(20) === 0x2f && fits((sizes & 0x3fff) + 1, (sizes >>> 14 & 0x3fff) + 1);
    }
    case 'VP8 ': return header.slice(23, 26) === '\x9d\x01\x2a' &&
      fits(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    default: return false;
  }
}
