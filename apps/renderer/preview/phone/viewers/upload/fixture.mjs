/** Add a disposable, deliberately interruptible chooser to the isolated viewer trial. */
export function installChooser(phone) {
  if (!document.querySelector('ex-phone-demo')) throw new Error('Use the isolated phone preview.');
  const { browser, request } = phone.trial, engine = phone.connection.engine;
  browser.phoneChooser = 1;
  browser.tabs[0].workflows = [{ kind: 'upload', id: request, multiple: true }];
  const open = engine.viewer;
  const steps = phone.trial.steps = [];
  engine.viewer = (...args) => {
    const socket = open(...args);
    const send = socket.send.bind(socket), token = crypto.randomUUID();
    socket.send = text => {
      const { id, method, body } = JSON.parse(text);
      if (method === 'state') return send(text);
      if (method !== 'chooser' || body.requestId !== request || body.tabId !== browser.active ||
          body.origin !== 'http://localhost:3000' || body.generation !== 1) throw new Error('Unexpected viewer action');
      const kind = body.part.kind;
      if (kind !== 'check' && body.token !== token) throw new Error('Wrong viewer');
      steps.push(kind);
      const ack = () => socket.reply({ id, result: { kind, token } });
      if (kind === 'upload-chunk' && body.part.offset > 0) {
        phone.trial.reject = () => socket.reply({ id, failed: true });
      } else queueMicrotask(ack);
    };
    return socket;
  };
}
