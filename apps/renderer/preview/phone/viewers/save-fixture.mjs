/** Synthetic metadata and receipts only. This gallery does not run an OS picker. */
export function installSaves(phone) {
  if (!document.querySelector('ex-phone-demo')) throw new Error('Use the isolated phone preview.');
  const { browser, request } = phone.trial, { engine } = phone.connection;
  browser.phoneDownload = 1;
  const name = 'January receipts – final.zip';
  browser.tabs[0].workflows = [{ kind: 'download', id: request, name, status: 'ready' }];
  const trial = phone.trial.saves = { actions: [], operations: [], status: 'pending', size: 49153, origin: 'https://receipts.example.test' };
  const record = operation => {
    if (trial.operations.includes(operation)) throw new Error('Replayed selection');
    trial.operations.push(operation);
  };
  phone.connection.canSave = () => true;
  phone.connection.files = async (scope, body) => {
    if (scope !== browser.scopeId) throw new Error('Stale workspace');
    trial.actions.push(body.action);
    if (body.action === 'report') {
      record(body.requestId);
      trial.report = body;
      if (trial.lose) throw new Error('Interrupted');
      if (trial.hold === 'report') await new Promise(resolve => { phone.trial.releaseReport = resolve; });
      return 'pending';
    }
    if (body.requestId !== trial.operations.at(-1)) throw new Error('Wrong operation');
    if (body.action === 'cancel') {
      if (trial.holdCancel) await new Promise(resolve => { phone.trial.releaseCancel = resolve; });
      return 'cancelled';
    }
    if (trial.lose) throw new Error('Missing receipt');
    if (trial.hold === 'status') await new Promise(resolve => { phone.trial.releaseStatus = resolve; });
    return trial.status;
  };
  const open = engine.viewer;
  engine.viewer = (...args) => {
    const socket = open(...args);
    let reviewId;
    socket.send = text => {
      const { id, method, body } = JSON.parse(text);
      trial.actions.push(method);
      const ack = result => queueMicrotask(() => socket.reply({ id, result }));
      if (method === 'layout' || method === 'state') return ack(browser);
      if (method === 'inspectDownload' && body.requestId === request && body.tabId === browser.active &&
          body.generation === browser.tabs[0].generation) {
        reviewId = crypto.randomUUID();
        return ack({ reviewId, name, size: trial.size, origin: trial.origin });
      }
      if (!reviewId || body.reviewId !== reviewId) throw new Error('Unreviewed operation');
      if (method === 'dismissDownload') { reviewId = undefined; return ack(null); }
      if (method !== 'saveDownload' || Object.keys(body).length !== 2) throw new Error('Unexpected viewer action');
      record(body.operation);
      return ack({ requestId: body.operation, status: 'preparing' });
    };
    return socket;
  };
}
