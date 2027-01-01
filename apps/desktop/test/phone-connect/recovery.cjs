const assert = require('node:assert/strict');
const { row, route, composer } = require('../phone-client/workspace.cjs');
const { sourceFile } = require('../phone-client/coding.cjs');

const threads = 'button[data-tab=threads]';
const files = '[data-screen=files]:not([inert]) ';
const editor = files + 'textarea[aria-label="Edit src/main.rs"]';
const edit = 'fn main() {\n    println!("unsaved on this phone");\n}\n';

async function selected(browser, { task, session, draft }) {
  await browser.wait(composer);
  assert.equal((await route(browser)).pathname, '/threads/' + task + '/' + session);
  await browser.until('the selected follow-up', () => browser.evaluate((doc, css, expected) =>
    doc.querySelector(css)?.value === expected, composer, draft));
}

async function openFiles(browser, task) {
  await browser.click('button[data-tab=tools]');
  await browser.click('[data-screen=tools]:not([inert]) [data-tool=files]');
  await browser.wait(files + '[data-focus="entry-src"]');
  assert.equal((await route(browser)).pathname, '/tools/' + task + '/files');
}

// Both checkouts contain src/main.rs. Leave the second one dirty and return
// to the first chat so re-entry cannot succeed just by restoring a file URL.
async function leaveEdit(browser, [first, second]) {
  const { click, wait, fill } = browser;
  await click(threads);
  await click(row(second));
  await selected(browser, second);
  await openFiles(browser, second.task);
  await click(files + '[data-focus="entry-src"]');
  await click(files + '[data-focus="entry-src/main.rs"]');
  await wait(files + 'pre', 'fn main() {}');
  const { read } = await sourceFile(browser, second.task);
  const disk = await read();
  assert.equal(Buffer.from(disk.content, 'base64').toString().replaceAll('\r\n', '\n'), 'fn main() {}\n');
  assert.match(disk.revision, /^[a-f0-9]{64}$/);
  await click(files + '[data-focus=edit]');
  await fill(editor, edit);
  await wait(files + '[data-focus=save]:enabled');
  await click(threads);
  await selected(browser, second);
  await click(threads);
  await click(row(first));
  await selected(browser, first);
  assert.deepEqual(await read(), disk);
  return disk;
}

async function recoverEdit(browser, drafts, disk) {
  const { click, wait, evaluate } = browser;
  const [first, second] = drafts;
  await click(threads);
  await selected(browser, first);
  await click(threads);
  for (const target of drafts) await wait(row(target), target.draft);
  await click(row(second));
  await selected(browser, second);
  await openFiles(browser, second.task);
  await click(files + '[data-focus="draft-src/main.rs"]');
  await wait(files + '[role=status]', 'Restored on this phone');
  await wait(files + '[data-focus=save]:enabled');
  const current = await route(browser);
  assert.equal(current.pathname, '/tools/' + second.task + '/files');
  assert.equal(current.searchParams.get('path'), 'src/main.rs');
  assert.equal(await evaluate((doc, css) => doc.querySelector(css).value, editor), edit);

  // Resolve the checkout again through the new document's own lease.
  const { read } = await sourceFile(browser, second.task);
  assert.deepEqual(await read(), disk);
  await click(files + '[data-focus=file-actions]');
  await click(files + '[data-focus=discard-file]');
  await wait(files + '[data-focus=confirm-entry]', 'Discard draft');
  await click(files + '[data-focus=confirm-entry]');
  await wait(files + 'pre', 'fn main() {}');
  assert.deepEqual(await read(), disk);
  console.log('The second checkout recovered the exact unsaved edit. Discard left the disk revision and bytes intact.');
}

module.exports = { leaveEdit, recoverEdit };
