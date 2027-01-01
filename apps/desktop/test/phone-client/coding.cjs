// Only used by the disposable Rust phone trial. These checks use the same
// scoped gateway as the UI. No workspace paths or engine keys cross into it.
const assert = require('node:assert/strict');

const active = screen => '[data-screen="' + screen + '"]:not([inert]) ';
const tab = name => 'button[data-tab="' + name + '"]';

async function checkEditor({ click, wait, fill, evaluate, traffic }, task) {
  const file = control => active('files') + '[data-focus="' + control + '"]';
  const base = '/phone/' + traffic.scope() + '/api/code-workspaces/' + task;
  const request = (path, body = null) => evaluate(async (doc, path, body, proof) => {
    const reply = await fetch(path, {
      method: body ? 'POST' : 'GET', mode: 'same-origin', credentials: proof ? 'omit' : 'same-origin',
      referrer: '', referrerPolicy: 'strict-origin', redirect: 'error', cache: 'no-store',
      headers: { 'X-Elevenex-Phone': '1', ...(proof && { 'X-Elevenex-Document': proof }),
        ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!reply.ok) throw new Error('Unexpected file operation status ' + reply.status);
    return reply.json();
  }, base + path, body, traffic.proof);
  const target = await request('');
  assert.equal(target.taskId, task);
  const address = { identity: target.identity, path: '/src/main.rs' };
  const read = () => request('/read', address);
  const text = file => Buffer.from(file.content, 'base64').toString('utf8').replaceAll('\r\n', '\n');
  const initial = await read();
  const saved = 'fn main() { println!("first save"); }\n';
  const draft = 'fn main() { println!("phone draft"); }\n';
  const concurrent = 'fn main() { println!("concurrent change"); }\n';
  const save = async () => {
    await click(file('save') + ':enabled');
    await wait(active('files') + '[role=status]', 'Saved');
  };
  await click(file('edit'));
  await fill(file('editor'), saved);
  await save();
  const disk = await read();
  assert.equal(text(disk), saved);
  assert.notEqual(disk.revision, initial.revision);

  await fill(file('editor'), draft);
  await wait(file('save') + ':enabled');
  await click(tab('threads'));
  await wait(active('thread') + '[data-focus=composer]');
  await click(tab('tools'));
  await wait(file('editor'));
  assert.equal(await evaluate((doc, css) => doc.querySelector(css).value, file('editor')), draft);
  assert.equal(text(await read()), saved);

  // Another writer changes the file in the same disposable checkout.
  const receipt = await request('/write', {
    ...address, revision: disk.revision, content: Buffer.from(concurrent).toString('base64'),
  });
  assert.ok(receipt.revision && receipt.revision !== disk.revision);
  await click(file('file-actions'));
  await click(file('check-disk'));
  await click(file('compare'));
  await wait(active('files') + 'pre', 'concurrent change');
  await wait(active('files') + 'pre', 'phone draft');
  await click(file('keep-draft'));
  assert.equal(text(await read()), concurrent);
  await save();
  assert.equal(text(await read()), draft);
  console.log('The editor kept a separate draft, compared a concurrent change and wrote only on Save.');
}

async function checkShell({ page, click, wait, until, evaluate, traffic }, task, terminal) {
  const area = active('terminal');
  const field = area + 'textarea[aria-label="Type in terminal"]';
  const receipt = area + 'ex-phone-terminal-keyboard small';
  await click(field);
  await until('live terminal input', () => evaluate((doc, css) => doc.activeElement?.matches(css), field));
  await page.debugger.sendCommand('Input.insertText', { text: 'echo PhoneRun98' });
  await wait(receipt, 'Received');
  await click(area + 'button[aria-label=Enter]');
  await wait(receipt, 'Received');
  // The keyboard acknowledges input before the program runs. Output history
  // freezes on open. Wait for the command result, not just its echoed input.
  const path = '/phone/' + traffic.scope() + '/api/desktop-workspace/tasks/' + task +
    '/terminals/' + terminal.id + '/context?generation=' + terminal.generation;
  await until('shell output', () => evaluate(async (doc, path, proof) => {
    const response = await fetch(path, {
      credentials: proof ? 'omit' : 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'X-Elevenex-Phone': '1', ...(proof && { 'X-Elevenex-Document': proof }) }, referrer: '',
    });
    return response.ok && (await response.json()).text.split(/\r?\n/).some(line => line.trim() === 'PhoneRun98');
  }, path, traffic.proof));
  await click(area + 'button[aria-label="Output history and copy"]');
  const history = area + 'textarea[aria-label="Terminal output"]';
  await wait(history);
  assert.ok(await evaluate((doc, css) => doc.querySelector(css).value.split(/\r?\n/)
    .some(line => line.trim() === 'PhoneRun98'), history));
  console.log('The terminal acknowledged typed input, ran the command and displayed the result.');
}

async function planForLater({ click, fill, wait, evaluate, traffic }) {
  const before = traffic.sends.length;
  const start = active('new'), brief = 'Later on Tablet';
  await click(tab('desk'));
  await click(active('desk') + '[aria-label="New work"]');
  await wait(start + '[data-focus=project]', 'Tablet');
  const choose = (key, label) => evaluate((doc, css, label) => {
    const control = doc.querySelector(css);
    const option = [...control.options].find(item => item.textContent.trim() === label);
    if (!option || option.disabled || control.disabled) return false;
    control.value = option.value;
    control.dispatchEvent(new doc.defaultView.Event('change', { bubbles: true }));
    return true;
  }, start + '[data-focus=' + key + ']', label);
  assert.ok(await choose('project', 'Tablet'));
  await wait(start + 'footer', 'Tablet');
  assert.ok(await choose('mode', 'Plan for later'));
  await fill(start + '[data-focus=brief]', brief);
  await click(start + '[data-focus=start]');
  await wait(active('task') + '[data-focus^=session-]');
  await click(active('task') + '[data-focus=resume-brief]');
  await wait(start + '[data-focus=brief]');
  assert.equal(await evaluate((doc, css) => doc.querySelector(css).value, start + '[data-focus=brief]'), brief);
  await click(tab('threads'));
  const composer = active('thread') + '[data-focus=composer]';
  await wait(composer);
  assert.equal(await evaluate((doc, css) => doc.querySelector(css).value, composer), 'First unsent follow-up');
  assert.equal(traffic.sends.length, before);
  console.log('Planning in another project kept the brief unsent and restored the original thread draft.');
}

module.exports = { checkEditor, checkShell, planForLater };
