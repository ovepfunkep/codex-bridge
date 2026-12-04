[CmdletBinding()]
param([switch]$Setup, [switch]$Check)

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'Start-CodexBridgeTunnel.ps1'
$directory = Join-Path $env:LOCALAPPDATA 'CodexBridge'
$idFile = Join-Path $directory 'tunnel-id.txt'
$keyFile = Join-Path $directory 'tunnel-key.dpapi'
$keyName = 'CODEX_BRIDGE_TUNNEL_RUNTIME_KEY'
$pattern = '^tunnel_[a-zA-Z0-9]+$'

if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'Codex Bridge launcher is missing.' }
if ($Check) {
    [pscustomobject]@{
        LauncherAvailable = $true
        TunnelIdSaved = Test-Path -LiteralPath $idFile -PathType Leaf
        ProtectedKeySaved = Test-Path -LiteralPath $keyFile -PathType Leaf
    }
    return
}

$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Local\CodexBridgeTunnel-$sid")
$locked = $false
$key = $null
$previousKey = [Environment]::GetEnvironmentVariable($keyName, 'Process')
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { Write-Host 'The tunnel shortcut is already open.'; return }
    $binary = Join-Path $PSScriptRoot 'tunnel-client.exe'
    $running = @(Get-Process -Name 'tunnel-client' -ErrorAction SilentlyContinue | Where-Object Path -EQ $binary)
    if ($running.Count) { Write-Host 'Codex Bridge Tunnel is already running.'; return }

    [void][IO.Directory]::CreateDirectory($directory)
    $tunnelId = if (-not $Setup -and (Test-Path -LiteralPath $idFile -PathType Leaf)) {
        (Get-Content -LiteralPath $idFile -Raw).Trim()
    }
    if ($tunnelId -notmatch $pattern) {
        $tunnelId = (Read-Host 'Enter the existing Tunnel ID (tunnel_...)').Trim()
        if ($tunnelId -notmatch $pattern) { throw 'Invalid tunnel ID. Use the existing ID from OpenAI Platform.' }
        [IO.File]::WriteAllText($idFile, $tunnelId)
    }

    if (-not $previousKey -or $Setup) {
        # Load the built-in module that matches this PowerShell version.
        Import-Module -Name (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
        if (-not $Setup -and (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
            try { $key = ConvertTo-SecureString ((Get-Content -LiteralPath $keyFile -Raw).Trim()) }
            catch { Write-Warning 'The saved key could not be opened. Enter the runtime key again.' }
        }
        if (-not $key) {
            $key = Read-Host 'Tunnel runtime API key (hidden input)' -AsSecureString
            if ($key.Length -eq 0) { throw 'A runtime key is required.' }
            if ((Read-Host 'Save the key encrypted for this Windows user? [y/N]') -match '^(?:y|yes)$') {
                [IO.File]::WriteAllText($keyFile, ($key | ConvertFrom-SecureString))
            } elseif ($Setup -and (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
                Remove-Item -LiteralPath $keyFile
            }
        }
        $credential = [PSCredential]::new('codex-bridge-tunnel', $key)
        [Environment]::SetEnvironmentVariable($keyName, $credential.GetNetworkCredential().Password, 'Process')
    }
    & $launcher -TunnelId $tunnelId
} catch {
    Write-Warning $_.Exception.Message
    Write-Host 'Run this script with -Setup to replace the saved tunnel ID or runtime key.'
} finally {
    [Environment]::SetEnvironmentVariable($keyName, $previousKey, 'Process')
    if ($key) { $key.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}

