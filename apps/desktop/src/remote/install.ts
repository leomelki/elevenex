import { shellQuote } from './ssh';

/**
 * Brings the engine to another machine and turns into its bridge.
 *
 * What the script says are lines `ELX:<nonce>:<word>`: the output of the
 * account's start-up files may come before them. It names the platform and is
 * told about the engine in one line, `<id> <packed> <digest> <bytes> <url or ->`.
 * If that is not there, the machine downloads it, and otherwise asks for it. The
 * file is checked, tried and moved to its place in one step, so there is never
 * half an engine. After `ready` the connection belongs to the engine.
 */
export interface Installer { readonly command: string; readonly payload: Buffer }

/** Development has homes of its own: it must not take over the data of the app that people use. */
export type Namespace = string | undefined;

function check(nonce: string, namespace: Namespace): void {
  if (!/^[a-f0-9]{32}$/.test(nonce) || namespace !== undefined && !/^[a-f0-9]{32}$/.test(namespace)) throw new Error('Invalid name for an installation');
}

/** Only this desktop's matching SSH bridge gets the new option. Shared desktops
 * and older Connect services keep their existing version negotiation. */
const command = (purpose: Purpose, namespace: Namespace) =>
  purpose !== 'bridge' ? purpose : namespace ? 'bridge --exact' : 'bridge --prefer-update';

/** What the engine does once it is there: connect the desktop, or join the machine to an account. */
export type Purpose = 'bridge' | 'connect enroll --from-desktop';

export function posixInstaller(nonce: string, purpose: Purpose, namespace?: Namespace): Installer {
  check(nonce, namespace);
  const script = [
    'umask 077',
    `say() { printf '\\nELX:${nonce}:%s\\n' "$1"; }`,
    'fail() { say "failed:$1"; exit 1; }',
    'case "$(uname -s)" in Linux) os=linux;; Darwin) os=macos;; *) fail platform;; esac',
    'case "$(uname -m)" in x86_64|amd64) cpu=x64;; aarch64|arm64) cpu=arm64;; *) fail platform;; esac',
    '[ -d "${HOME:-}" ] || fail folder',
    `home="$HOME/.elevenex/${namespace ? `server-dev/${namespace}` : 'server'}"`,
    'say "platform:$os-$cpu"',
    'read -r id packed digest bytes url || exit 1',
    'engine="$home/engines/$id/elevenex-engine"',
    'if [ ! -x "$engine" ]; then ' + [
      'mkdir -p "$home/engines" && new=$(mktemp -d "$home/engines/.new-XXXXXX") || fail folder',
      `trap 'rm -rf "$new"' EXIT`,
      'trap "exit 1" HUP INT TERM',
      'sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1"; else openssl dgst -sha256 -r "$1"; fi 2>/dev/null | cut -c1-64; }',
      'is() { [ "$(sum "$1")" = "$2" ]; }',
      'if [ "$url" != - ]; then say download; { curl -fsSL --proto =https --connect-timeout 10 --speed-limit 1000 --speed-time 15 -o "$new/packed" "$url" || wget -q -T 15 -t 1 -O "$new/packed" "$url"; } </dev/null >/dev/null 2>&1; fi',
      'if ! is "$new/packed" "$packed"; then say upload; head -c "$bytes" > "$new/packed" || fail space; is "$new/packed" "$packed" || fail damaged; fi',
      'say install',
      '{ gzip -dc "$new/packed" > "$new/elevenex-engine" && rm "$new/packed" && chmod 700 "$new/elevenex-engine"; } 2>/dev/null || fail space',
      'is "$new/elevenex-engine" "$digest" || fail damaged',
      '"$new/elevenex-engine" version >/dev/null 2>&1 </dev/null || fail run',
      // Another desktop may have brought the same one a moment ago.
      '[ -x "$engine" ] || mv "$new" "$home/engines/$id" 2>/dev/null',
      '[ -x "$engine" ] || fail folder',
      'rm -rf "$new" "$home/engines/$id"/.new-*',
      'trap - EXIT HUP INT TERM',
    ].join('; ') + '; fi',
    'say ready',
    `exec "$engine" ${command(purpose, namespace)}`,
  ].join('; ');
  // The script is one line at the beginning of the input, so that the command
  // line means nothing to whichever shell sees it first: the login shell of the
  // account, or cmd and PowerShell on Windows. cmd would act on `<`, `>`, `|`
  // and `&` before it finds out that there is no `sh`. `read` stops right after
  // the line.
  return { command: `sh -c ${shellQuote('IFS= read -r script; eval "$script"')}`, payload: Buffer.from(script + '\n') };
}

/**
 * The same for Windows PowerShell 5.1, which cmd and PowerShell can both start.
 *
 * Its console stream can wait forever on the pipe of SSH, so the inherited handle
 * is read through a stream without a buffer. The loader takes exactly the script,
 * and the bridge inherits the handle behind the last byte that was read.
 */
export function windowsInstaller(nonce: string, purpose: Purpose, namespace?: Namespace): Installer {
  check(nonce, namespace);
  const folder = ['Elevenex', ...(namespace ? ['server-dev', namespace] : ['server']), 'engines'].join('\\');
  const script = String.raw`
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
function Say([string]$word) { [Console]::Write([char]10+'ELX:${nonce}:'+$word+[char]10); [Console]::Out.Flush() }
function Fail([string]$why) { Say ('failed:'+$why); exit 1 }
$arch=if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
switch ($arch) { 'AMD64' { $cpu='x64' } 'ARM64' { $cpu='arm64' } default { Fail 'platform' } }
$local=[Environment]::GetFolderPath('LocalApplicationData')
if (!$local) { Fail 'folder' }
$engines=Join-Path $local '${folder}'
Say ('platform:windows-'+$cpu)
$line=[Text.StringBuilder]::new()
while (($byte=$channel.ReadByte()) -ne 10) { if ($byte -lt 0 -or $line.Length -gt 1024) { exit 1 }; [void]$line.Append([char]$byte) }
$id,$packed,$digest,$bytes,$url=$line.ToString().Split(' ')
$engine=Join-Path $engines ($id+'\elevenex-engine.exe')
function Test-Sum([string]$path,[string]$sum) { (Test-Path -LiteralPath $path) -and (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -eq $sum }
function Test-SmartAppBlock([string]$path,[datetime]$since) {
  # 4551 alone also covers enterprise policies. Match this launch in Code Integrity
  # without sending event data, account paths or localized messages over SSH.
  $filter=@{LogName='Microsoft-Windows-CodeIntegrity/Operational'; Id=3077; StartTime=$since}
  # Event Log can publish the block some time after CreateProcess returns.
  foreach ($wait in 0,150,300,600) {
    Start-Sleep -Milliseconds $wait
    try {
      foreach ($record in (Get-WinEvent -FilterHashtable $filter -MaxEvents 8 -ErrorAction Stop)) {
        $fields=@{}
        foreach ($field in ([xml]$record.ToXml()).Event.EventData.Data) { $fields[$field.Name]=$field.InnerText }
        # Windows records an NT device path instead of a drive letter.
        $file=$fields['File Name'] -replace '^\\Device\\HarddiskVolume\d+',''
        if ($file -ne $path.Substring(2) -and $file -ne $path) { continue }
        return $fields.PolicyName -eq 'VerifiedAndReputableDesktop' -and $fields.Status -eq '0xc0e90002'
      }
    } catch { } # Nothing yet, or this account may not read the log.
  }
  # Then its state decides. Windows does not combine it with the policies of an organization.
  try { return (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction Stop).VerifiedAndReputablePolicyState -eq 1 } catch { return $false }
}
function Start-Engine([string]$path,[string]$arguments) {
  # A PowerShell pipeline would turn the connection into text and hide the Win32 error.
  $start=[Diagnostics.ProcessStartInfo]::new($path,$arguments)
  $start.UseShellExecute=$false
  $start.RedirectStandardOutput=$arguments -eq 'version'
  $since=[DateTime]::Now
  try { return [Diagnostics.Process]::Start($start) } catch {
    $code=[int]$_.Exception.GetBaseException().NativeErrorCode
    $reason='run:'+$code
    if ($code -eq 4551 -and (Test-SmartAppBlock $path $since)) { $reason+=':sac' }
    if ($start.RedirectStandardOutput) { Fail $reason }
    # After ready, stdout belongs to the binary bridge, including on a cached install.
    [Console]::Error.WriteLine('ELX:${nonce}:failed:'+$reason)
    exit 1
  }
}
if (!(Test-Path -LiteralPath $engine)) {
  $new=Join-Path $engines ('.new-'+[Guid]::NewGuid().ToString('N'))
  try { [void][IO.Directory]::CreateDirectory($new) } catch { Fail 'folder' }
  try {
    $file=Join-Path $new 'packed'; $program=Join-Path $new 'elevenex-engine.exe'
    if ($url -ne '-') {
      Say 'download'
      try {
        [Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri $url -OutFile $file
      } catch { }
    }
    if (!(Test-Sum $file $packed)) {
      Say 'upload'
      $to=[IO.File]::Create($file); $buffer=[byte[]]::new(65536); $left=[int64]$bytes
      try { while ($left -gt 0) { $n=$channel.Read($buffer,0,[int][Math]::Min([int64]$buffer.Length,$left)); if (!$n) { exit 1 }; $to.Write($buffer,0,$n); $left-=$n } } finally { $to.Dispose() }
      if (!(Test-Sum $file $packed)) { Fail 'damaged' }
    }
    Say 'install'
    $from=[IO.Compression.GZipStream]::new([IO.File]::OpenRead($file),[IO.Compression.CompressionMode]::Decompress)
    try { $to=[IO.File]::Create($program); try { $from.CopyTo($to) } catch { Fail 'space' } finally { $to.Dispose() } } finally { $from.Dispose() }
    [IO.File]::Delete($file)
    if (!(Test-Sum $program $digest)) { Fail 'damaged' }
    $probe=Start-Engine $program 'version'
    try { [void]$probe.StandardOutput.ReadToEnd(); $probe.WaitForExit(); if ($probe.ExitCode -ne 0) { Fail 'run' } } finally { $probe.Dispose() }
    try { [IO.Directory]::Move($new,(Join-Path $engines $id)) } catch { if (!(Test-Path -LiteralPath $engine)) { Fail 'folder' } }
  } finally { if ([IO.Directory]::Exists($new)) { [IO.Directory]::Delete($new,$true) } }
}
Say 'ready'
$process=Start-Engine $engine '${command(purpose, namespace)}'
try { $process.WaitForExit(); exit $process.ExitCode } finally { $process.Dispose() }
`;
  const payload = Buffer.from(script);
  const loader = `
$ErrorActionPreference='Stop'
$console=[Console]::OpenStandardInput()
$handle=$console.GetType().GetField('_handle',[Reflection.BindingFlags]'NonPublic,Instance').GetValue($console).DangerousGetHandle()
$channel=[IO.FileStream]::new([Microsoft.Win32.SafeHandles.SafeFileHandle]::new($handle,$false),[IO.FileAccess]::Read,1)
$payload=[byte[]]::new(${payload.length}); $at=0
while ($at -lt $payload.Length) { $n=$channel.Read($payload,$at,$payload.Length-$at); if (!$n) { exit 1 }; $at+=$n }
& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($payload)))`;
  return { command: 'powershell.exe -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ' + Buffer.from(loader, 'utf16le').toString('base64'), payload };
}
