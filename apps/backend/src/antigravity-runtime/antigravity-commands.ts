import { buildAugmentedEnvAsync, findBinaryAsync } from '../config/system-paths.js';
import type { AgentAutocompleteItem } from '../agent-runtime/agent-runtime.types.js';
import { acpObject, AcpStdio } from './acp-stdio.js';
import { acpList, acpText, ANTIGRAVITY_INSTALL, antigravityEnvironment, initializeAntigravity } from './antigravity-acp.js';

export function antigravityCommands(value: unknown): AgentAutocompleteItem[] {
  return acpList(value, 256).flatMap(value => {
    const command = acpObject(value);
    const name = acpText(command.name, 160);
    if (!/^[\w][\w.:-]*$/.test(name)) return [];
    const token = `/${name}`;
    return [{
      id: `antigravity:${name}`, kind: 'command', trigger: token, label: token, insertText: token,
      description: acpText(command.description, 1000),
      detail: acpText(acpObject(command.input).hint, 400),
    }];
  });
}

export async function discoverAntigravityCommands(cwd: string, request: AbortSignal): Promise<AgentAutocompleteItem[]> {
  const signal = AbortSignal.any([request, AbortSignal.timeout(10_000)]);
  const [binary, env] = await Promise.all([findBinaryAsync('agy'), buildAugmentedEnvAsync(process.env, cwd, { signal })]);
  signal.throwIfAborted();
  if (!binary) throw new Error(ANTIGRAVITY_INSTALL);
  let receive!: (items: AgentAutocompleteItem[]) => void;
  const advertised = new Promise<AgentAutocompleteItem[]>(resolve => { receive = resolve; });
  const transport = new AcpStdio(binary, cwd, antigravityEnvironment(env), {
    notification: (method, params) => {
      if (method !== 'session/update') return;
      const update = acpObject(acpObject(params).update);
      if (update.sessionUpdate === 'available_commands_update')
        receive(antigravityCommands(update.availableCommands));
    },
    request: () => undefined,
    closed: () => receive([]),
  });
  const close = () => transport.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    const capabilities = await initializeAntigravity(transport);
    const opened = await transport.request('session/new', { cwd, mcpServers: [] }, 7_500);
    // Older ACP builds never send the optional command notification.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const items = await Promise.race([
        advertised,
        new Promise<AgentAutocompleteItem[]>(resolve => { timer = setTimeout(() => resolve([]), 1500); }),
      ]);
      if (acpObject(capabilities.sessionCapabilities).close != null && typeof opened.sessionId === 'string' && !signal.aborted)
        await transport.request('session/close', { sessionId: opened.sessionId }, 500).catch(() => undefined);
      return items;
    } finally {
      clearTimeout(timer);
    }
  } finally {
    signal.removeEventListener('abort', close);
    transport.close();
  }
}
