# Inspect only the bundled Node supervisor for this account and installation.
# The desktop approves one lifetime of that process, never just a PID.
$ErrorActionPreference = 'Stop'
$root = [regex]::Escape($env:ELEVENEX_EARLIER)
$image = '^(' + $root + '\\runtimes\\runtime-(?:pr-[1-9]\d*-)?([a-f0-9]{40})-windows-(?:x64|arm64))\\backend\\node\\node\.exe$'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
foreach ($process in [Diagnostics.Process]::GetProcessesByName('node')) {
    try {
        # Pin the handle before checking the command. Even if it exits, Kill
        # cannot act on a different program that has inherited its number.
        try {
            [void]$process.Handle
            $path = $process.MainModule.FileName
        } catch { continue }
        if ($path -notmatch $image) { continue }
        $folder = [regex]::Escape($Matches[1])
        $version = $Matches[2]
        $script = $root + '\\clients\\[a-f0-9]{64}\\runtime\.js'
        $arguments = @([regex]::Escape($path), $script, 'daemon(?:-background)?', $root, $folder, $version)
        $command = '^' + (($arguments | ForEach-Object { '(?:"' + $_ + '"|' + $_ + ')' }) -join '\s+') + '$'
        $details = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $process.Id)
        if (!$details -or $details.CommandLine -notmatch $command) { continue }
        if ((Invoke-CimMethod -InputObject $details -MethodName GetOwnerSid).Sid -ne $sid) { continue }
        if ($process.HasExited) { continue }
        $owner = '{0} {1}' -f $process.Id, $process.StartTime.ToFileTimeUtc()
        if (!$env:ELEVENEX_APPROVED) { [Console]::WriteLine($owner); return }
        if ($owner -eq $env:ELEVENEX_APPROVED) {
            $process.Kill()
            if (!$process.WaitForExit(5000)) { exit 1 }
            return
        }
    } finally { $process.Dispose() }
}
