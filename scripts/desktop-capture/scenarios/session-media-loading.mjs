import assert from 'node:assert/strict';

export default async function* (capture) {
  await capture.evaluate(() => { location.href = '/conversation'; });
  await capture.waitFor(() => document.querySelector('.async-gallery .image-slot'));
  const phase = value => capture.component('ex-conversation-demo', (owner, value) => owner.mediaPhase.set(value), value);
  const geometry = () => capture.evaluate(() => [...document.querySelectorAll('.image-preview-demo .media-frame, .async-media .image-slot, .async-media .compare-images, .async-media .media-window')].map(element => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  }));
  for (const theme of ['light', 'dark']) {
    await capture.theme(theme);
    for (const narrow of [false, true]) {
      await capture.viewport(narrow ? 1000 : 1440, narrow ? 760 : 960);
      await capture.reducedMotion(narrow);
      await phase('loading');
      const before = await geometry();
      assert.equal(before.length, 6, 'Reserve the standalone image, three gallery slots, the comparison and the recording');
      for (const value of ['partial', 'ready', 'error', 'ready']) {
        await phase(value);
        assert.deepEqual((await geometry()).map(frame => frame.height), before.map(frame => frame.height),
          `${value} changed gallery, comparison or recording height`);
      }
      const ready = await geometry();
      assert.ok(ready[1].width < before[1].width / 2, 'The portrait slot should narrow to the image');
      assert.ok(ready[4].width < before[4].width, 'The comparison stage should fit its portrait images');
      assert.equal(await capture.evaluate(() => {
        const thumbs = [...document.querySelectorAll('.async-gallery .image img')];
        return thumbs.length === 3 && thumbs.every((image, index) => {
          const box = image.getBoundingClientRect();
          const previous = thumbs[index - 1]?.getBoundingClientRect();
          return Math.abs(box.width / box.height - image.naturalWidth / image.naturalHeight) < 0.02
            && (!previous || box.left - previous.right <= 9);
        });
      }), true, 'Mixed viewport widths should keep tightly packed, undistorted thumbnails');
      await capture.evaluate(() => document.querySelector('.async-gallery').scrollIntoView({ block: 'center' }));
      await capture.evaluate(() => document.querySelector('.async-gallery .image').focus());
      await capture.press('Enter');
      await capture.waitFor(() => document.querySelector('.image-viewer[aria-label="One"] .picture.ready'));
      await capture.press('ArrowRight');
      await capture.waitFor(() => document.querySelector('.image-viewer[aria-label="Two"] .picture.ready'));
      const prefix = `${theme}-${narrow ? 'narrow-reduced' : 'wide'}`;
      yield { name: `${prefix}-gallery-viewer`, inspect: ['.image-viewer', '.picture', '.navigation'] };
      await capture.press('Escape');
      await capture.waitFor(() => !document.querySelector('.image-viewer'));
      assert.equal(await capture.evaluate(() => !!document.activeElement?.closest('.async-gallery')), true);
      yield { name: `${prefix}-gallery-ready`, inspect: ['.async-gallery .image-slot'], metadata: { frames: ready } };
      await capture.evaluate(() => document.querySelector('.async-comparison').scrollIntoView({ block: 'center' }));
      yield { name: `${prefix}-comparison-ready`, inspect: ['.async-comparison .compare-images', '.async-comparison input'] };
      await phase('error');
      await capture.evaluate(() => document.querySelector('.async-recording').scrollIntoView({ block: 'center' }));
      yield { name: `${prefix}-recording-unavailable`, inspect: ['.async-recording .media-window', '.async-recording .controls'] };
    }
  }
}
