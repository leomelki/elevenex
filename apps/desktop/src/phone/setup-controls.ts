import type { SetupView } from './setup';

type Action = 'chain' | 'key' | 'refresh' | 'save' | 'cancel';
export type SetupFocus = Exclude<Action, 'cancel'> | 'address';

/** Serialized into the isolated, script-free setup document. Each call handles
 * one user action. The existing controls retain drafts across OS pickers. */
function choose(view: SetupView, problem: string, focus: SetupFocus | undefined): Promise<unknown> {
  const element = (id: string) => document.getElementById(id)!;
  const button = (id: string) => document.querySelector<HTMLButtonElement>('#' + id)!;
  const input = (id: string) => document.querySelector<HTMLInputElement>('#' + id)!;
  const host = document.querySelector<HTMLSelectElement>('#host')!;
  const listen = document.querySelector<HTMLSelectElement>('#listen')!;
  const fields = document.querySelector<HTMLFieldSetElement>('#fields')!;
  const chain = button('chain'), key = button('key'), refresh = button('refresh'), save = button('save');
  const proxy = input('proxy'), phonePort = input('phone-port'), localPort = input('local-port');
  const initial = focus === undefined ? view.saved : undefined;
  const issue = element('issue');
  issue.textContent = problem;
  issue.hidden = !problem;
  fields.disabled = false;
  fields.removeAttribute('aria-busy');
  button('cancel').disabled = false;
  save.textContent = view.replacing ? 'Replace settings' : 'Save settings';
  if (view.replacing) {
    element('save-note').textContent = 'Replaces phone-host.json in your desktop profile. Access stays off until you confirm.';
  }
  const loaded = view.expires !== undefined;
  chain.textContent = loaded ? 'Change chain…' : 'Choose chain…';
  key.disabled = !loaded;
  key.textContent = view.keyReady ? 'Change key…' : 'Choose key…';
  element('chain-status').textContent = view.expires ?
    'Valid until ' + new Date(view.expires).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'PEM, server certificate first';
  element('key-status').textContent = view.keyReady ? 'Matches certificate' : 'Matching unencrypted PEM';
  element('chain-status').classList.toggle('ready', loaded);
  element('key-status').classList.toggle('ready', view.keyReady);

  if (initial) {
    input(initial.proxy ? 'proxy' : 'direct').checked = true;
    phonePort.value = initial.phonePort;
    localPort.value = initial.upstreamPort;
  }
  const options = (select: HTMLSelectElement, rows: HTMLOptionElement[], chosen: string, prompt: string) => {
    const value = rows.some(row => row.value === chosen) ? chosen : rows.length === 1 && !chosen ? rows[0]!.value : '';
    if (!value) {
      const empty = new Option(prompt, '');
      empty.disabled = true;
      rows.unshift(empty);
    }
    select.replaceChildren(...rows);
    select.value = value;
    select.disabled = !rows.some(row => row.value);
  };
  options(host, view.names.map(name => new Option(name, name)), initial?.host ?? host.value,
    loaded ? 'Choose a certified address' : 'Choose a certificate first');

  const literal = () => host.value.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(host.value);
  const address = (name: string, port: string) =>
    'https://' + (name.includes(':') ? '[' + name + ']' : name) + (port === '443' ? '' : ':' + port);
  const validPort = (field: HTMLInputElement) => {
    const valid = /^[1-9]\d{0,4}$/.test(field.value) && Number(field.value) <= 65535;
    field.setAttribute('aria-invalid', String(!valid));
    return valid;
  };
  const update = () => {
    const viaProxy = proxy.checked;
    const upstreamValid = !viaProxy || validPort(localPort);
    const valid = validPort(phonePort) && upstreamValid;
    const ready = !!host.value && !!listen.value && valid;
    save.disabled = !ready || !view.keyReady;
    element('hint').textContent = !valid ? 'Use a port from 1 to 65535.' :
      viaProxy ? 'Your proxy must verify TLS to ' + address(listen.value, localPort.value) + ' and preserve the original Host.' :
      listen.disabled ? 'No matching private interface. Connect to your LAN or VPN and refresh, or use a private proxy.' :
      !listen.value ? 'Choose the one interface your browser can reach.' :
      !host.value || literal() ? 'Only this private address will accept connections.' :
      'On the browsing device, this name must point to ' + listen.value;
    element('address').textContent = !loaded ? 'Choose the certificate trusted by your browser.' :
      !host.value ? 'Choose the name or IP your browser will use.' :
      !valid ? 'Check the port numbers.' : address(host.value, phonePort.value);
    document.querySelector('.preview')!.classList.toggle('complete', ready && view.keyReady);
  };
  const network = (chosen: string) => {
    const viaProxy = proxy.checked;
    element('network').textContent = viaProxy ? 'Loopback address' : 'Private interface';
    refresh.hidden = viaProxy;
    element('upstream').hidden = !viaProxy;
    const rows = viaProxy ? [new Option('127.0.0.1'), new Option('::1')] :
      view.interfaces.filter(item => !literal() || item.address === host.value)
        .map(item => new Option(item.address + (item.name ? ' · ' + item.name : ''), item.address));
    options(listen, rows, viaProxy ? chosen || '127.0.0.1' : literal() ? host.value : chosen,
      rows.length ? 'Choose a private interface' : 'No matching interface');
    update();
  };
  network(initial?.listen ?? listen.value);
  let target: HTMLElement = initial ? host : chain;
  if (focus === 'address') target = !host.value ? host : !listen.value && !listen.disabled ? listen : phonePort;
  else if (focus) target = button(focus);
  if (target.matches(':disabled')) target = chain;
  target.focus();
  if (problem) issue.scrollIntoView({ block: 'nearest' });

  return new Promise(resolve => {
    const events = new AbortController();
    const listener = { signal: events.signal };
    const finish = (event: Event, action: Action) => {
      if (!event.isTrusted || (action === 'save' && save.disabled)) return;
      events.abort();
      fields.disabled = true;
      fields.setAttribute('aria-busy', 'true');
      button('cancel').disabled = true;
      save.disabled = true;
      if (action === 'save') save.textContent = 'Saving…';
      resolve(action === 'save' ? {
        host: host.value, listen: listen.value, proxy: proxy.checked,
        phonePort: phonePort.value, upstreamPort: localPort.value,
      } : action);
    };
    for (const action of ['chain', 'key', 'refresh', 'save', 'cancel'] as const)
      button(action).addEventListener('click', event => finish(event, action), listener);
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); finish(event, 'cancel'); }
    }, listener);
    const direct = input('direct');
    for (const route of [direct, proxy]) route.addEventListener('change', () => {
      const last = route === direct ? proxy : direct;
      last.dataset['port'] = phonePort.value;
      last.dataset['listen'] = listen.value;
      phonePort.value = route.dataset['port'] ?? (proxy.checked ? '443' : '7443');
      network(route.dataset['listen'] ?? '');
    }, listener);
    host.addEventListener('change', () => network(listen.value), listener);
    listen.addEventListener('change', update, listener);
    phonePort.addEventListener('input', update, listener);
    localPort.addEventListener('input', update, listener);
  });
}

export function choiceProgram(view: SetupView, problem: string, focus?: SetupFocus): string {
  return '(' + choose.toString() + ')(' + JSON.stringify(view) + ',' + JSON.stringify(problem) + ',' + JSON.stringify(focus) + ')';
}
