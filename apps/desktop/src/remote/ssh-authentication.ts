/**
 * Login progress reported by the OpenSSH client with `-v`.
 *
 * `key-accepted` means the server accepted a public key and the client is
 * finishing that login. A long wait here is usually a signature waiting on a
 * person or device (an agent that confirms each use such as 1Password, a
 * security-key touch, a smart-card PIN). Occasionally it is a slow server-side
 * account check, so callers must not present it as certain.
 */
export type SshAuthentication = 'connecting' | 'authenticating' | 'key-accepted' | 'authenticated';

// Client messages that are stable across OpenSSH 8.7+ and Win32-OpenSSH, which
// the app requires for its session options. They are not localized; unknown
// output only means that no progress is reported.
function progress(line: string): SshAuthentication | undefined {
  if (line.startsWith('Authenticated to ')) return 'authenticated';
  if (!line.startsWith('debug1: ')) return undefined;
  const message = line.slice(8);
  if (message.startsWith('Server accepts key: ')) return 'key-accepted';
  if (message.startsWith('Authentication succeeded ') || message.startsWith('mux_client_request_session: master session id')) return 'authenticated';
  if (/^(?:Authenticating to |Offering public key: |Trying private key: |Next authentication method: |Authentications that can continue: )/.test(message)) return 'authenticating';
  return undefined;
}
// Output added by `-v` itself. Removing it keeps error classification identical
// to a client without `-v`, including when ssh_config sets LogLevel QUIET.
const verbose = /^(?:debug[123]: |OpenSSH_\S+[, ]|Authenticated to |Transferred: sent |Bytes per second: sent )/;
// Terminal styling, such as PowerShell 7 coloring "sh: The term 'sh' is not
// recognized", would otherwise hide the text that error classification reads.
const ESC = String.fromCharCode(27); const BEL = String.fromCharCode(7);
// CSI (colors, cursor), OSC (titles, links) ended by BEL or ST, and two-byte escapes.
const ESCAPE_SEQUENCE = new RegExp(`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-Z\\\\-_])`, 'g');
/** Diagnostic line recording that OpenSSH could not use the configured agent. */
export const AGENT_UNREACHABLE = 'SSH agent unreachable:';
// A line this long is not client progress; pass it through instead of buffering it.
const MAXIMUM_PARTIAL_LINE = 4096;

/** Splits SSH stderr into login progress and diagnostic text. */
export class SshStderr {
  private partial = '';
  private current: SshAuthentication = 'connecting';
  /** Remaining lines of a multi-line command that `-v` echoes after "Sending command:". */
  private echo: string[] = [];
  constructor(private readonly changed: (state: SshAuthentication) => void = () => undefined, private readonly command = '') {}
  get authentication(): SshAuthentication { return this.current; }

  /** Returns the diagnostic text in this chunk; a trailing partial line waits for its end. */
  write(text: string): string {
    const lines = (this.partial + text).split('\n');
    this.partial = lines.pop() ?? '';
    let kept = '';
    for (const line of lines) kept += this.line(line);
    if (this.partial.length > MAXIMUM_PARTIAL_LINE) { kept += this.partial; this.partial = ''; }
    return kept;
  }
  end(): string { const rest = this.partial; this.partial = ''; return rest ? this.line(rest).slice(0, -1) : ''; }

  private line(styled: string): string {
    const raw = styled.replace(ESCAPE_SEQUENCE, '');
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    // The echo is the app's own command, never remote output. OpenSSH may
    // truncate a long message, so the last echoed line can be a prefix.
    if (line.startsWith('debug1: Sending command: ')) this.echo = this.command.split('\n').slice(1);
    else if (this.echo.length && this.echo[0]!.startsWith(line)) { this.echo.shift(); return ''; }
    else this.echo = [];
    // Only -v reveals that a configured agent (1Password, ssh-agent) is missing or broken;
    // without it the failure reads as a bad key file. Keep that fact for classification.
    // "agent not present" just means no agent is configured, which is not a problem.
    const agent = /^debug1: get_agent_identities: (?:ssh_get_authentication_socket|ssh_fetch_identitylist): (.+)$/.exec(line);
    if (agent?.[1] && !/agent not present/i.test(agent[1])) return `${AGENT_UNREACHABLE} ${agent[1]}\n`;
    const next = progress(line);
    if (next && next !== this.current) { this.current = next; this.changed(next); }
    return verbose.test(line) ? '' : `${raw}\n`;
  }
}
