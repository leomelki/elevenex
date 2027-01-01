// Build-only Electron process. Use the same rasterized brand mark as desktop.
import { app, nativeImage } from 'electron';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

app.dock?.hide();
try {
  const source = nativeImage.createFromPath(fileURLToPath(new URL('../apps/desktop/assets/icons/png/1024x1024.png', import.meta.url)));
  if (source.isEmpty()) throw new Error('Missing Elevenex application icon');
  // System masks cut their own corners. Extend the tile's charcoal background
  // to the full square, keeping the traced logo inside the circular safe area.
  const bitmap = source.toBitmap();
  for (let i = 0; i < bitmap.length; i += 4) {
    if (bitmap[i + 3] < 255) bitmap.writeUInt32LE(0xff0e0e0d, i);
  }
  const tile = nativeImage.createFromBitmap(bitmap, source.getSize());
  for (const width of [180, 192, 512]) {
    const file = new URL(`../apps/desktop/phone/icons/phone-${width}.png`, import.meta.url);
    await writeFile(file, tile.resize({ width, height: width, quality: 'best' }).toPNG());
  }
  app.exit(0);
} catch (error) {
  console.error(error);
  app.exit(1);
}
