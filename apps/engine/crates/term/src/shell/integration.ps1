# Passed on the command line, because the default execution policy of Windows
# does not let a script file run. The user's profile was read before this.
$global:__Elevenex = @{
    Token = $env:ELEVENEX_TERMINAL_TOKEN
    Prompt = $function:prompt
    ReadLine = $function:PSConsoleHostReadLine
    Running = $false
    Last = 0
}
# Modern tools print UTF-8 whatever the console is set to.
try { [Console]::OutputEncoding = [Console]::InputEncoding = New-Object Text.UTF8Encoding $false } catch {}
Remove-Item Env:ELEVENEX_TERMINAL_TOKEN, Env:ELEVENEX_TERMINAL_CWD -ErrorAction Ignore
if ($env:ELEVENEX_TERMINAL_SHELL_INTEGRATION -eq '0' -or
    $ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    [Console]::Write("$([char]27)]133;X;$($global:__Elevenex.Token)$([char]7)")
    Remove-Variable __Elevenex -Scope Global
} else {
    function global:__ElevenexMark([string]$kind, $value) {
        $end = if ($null -eq $value) { '' } else { ";$value" }
        return "$([char]27)]133;$kind;$($global:__Elevenex.Token)$end$([char]7)"
    }
    function global:__ElevenexEscape([string]$value, [int]$limit) {
        if ($value.Length -gt $limit) { return '' }
        return $value.Replace('\', '\\').Replace(';', '\x3b').Replace("`r", '').Replace("`n", '\x0a').Replace("`t", '\x09')
    }
    if ($null -ne $global:__Elevenex.ReadLine) {
        function global:PSConsoleHostReadLine {
            $line = $global:__Elevenex.ReadLine.Invoke()
            if (-not [string]::IsNullOrWhiteSpace($line)) {
                $global:__Elevenex.Running = $true
                [Console]::Write((__ElevenexMark 'E' (__ElevenexEscape $line 4096)) + (__ElevenexMark 'C'))
            }
            return $line
        }
    }
    function global:prompt {
        $succeeded = $global:?
        Set-StrictMode -Off
        $entry = Get-History -Count 1
        $new = $null -eq $global:__Elevenex.ReadLine -and $entry.Id -gt $global:__Elevenex.Last
        if ($global:__Elevenex.Running -or $new) {
            if ($new) { [Console]::Write((__ElevenexMark 'H' (__ElevenexEscape $entry.CommandLine 4096))) }
            # Whether it succeeded is all PowerShell knows. LASTEXITCODE may be
            # left over from an earlier program.
            [Console]::Write((__ElevenexMark 'D' ([int](-not $succeeded))))
            $global:__Elevenex.Running = $false
        }
        $global:__Elevenex.Last = $entry.Id
        # The user's prompt may show whether the last command failed.
        if (-not $succeeded) { Write-Error 'failure' -ErrorAction Ignore }
        $text = $global:__Elevenex.Prompt.Invoke()
        $directory = if ($pwd.Provider.Name -eq 'FileSystem') { $pwd.ProviderPath } else { '' }
        return (__ElevenexMark 'P' (__ElevenexEscape $directory 8192)) + $text + (__ElevenexMark 'B')
    }
}
