[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^tunnel_[a-zA-Z0-9]+$')]
    [string]$TunnelId,
    [string]$ProjectConfig,
    [string]$StateDirectory,
    [switch]$Managed,
    [switch]$Doctor,
    [string]$ControlDirectory,
    [Security.SecureString]$ProtectedKey
)

$ErrorActionPreference = 'Stop'
$client = Join-Path $PSScriptRoot 'tunnel-client.exe'
$bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/codex-bridge/dist/index.mjs'
foreach ($path in @($client, $bundle)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Required file not found: $path"
    }
}

$installedConfig = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
$bridge = (Get-Content -LiteralPath $installedConfig -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
$runtimeDirectory = ($bridge.env.PATH -split ';')[0]
$node = Join-Path $runtimeDirectory 'node.exe'
$codex = $bridge.env.CODEX_BRIDGE_CLI
foreach ($path in @($node, $codex)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Bridge runtime not found: $path"
    }
}

function Get-BridgeActivity {
    $probe = [Diagnostics.ProcessStartInfo]::new($node)
    $probe.UseShellExecute = $false
    $probe.CreateNoWindow = $true
    $probe.RedirectStandardOutput = $true
    $probe.RedirectStandardError = $true
    $probe.ArgumentList.Add($bundle)
    $probe.ArgumentList.Add('active-tasks')
    $null = $probe.Environment.Remove('CODEX_BRIDGE_TUNNEL_RUNTIME_KEY')
    $child = $null
    try {
        $child = [Diagnostics.Process]::Start($probe)
        $output = $child.StandardOutput.ReadToEndAsync()
        $null = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit(6000)) {
            $child.Kill($true)
            $null = $child.WaitForExit(2500)
            return
        }
        if ($child.ExitCode -ne 0) { return }
        $count = 0
        if ([int]::TryParse($output.GetAwaiter().GetResult().Trim(),[ref]$count) -and $count -ge 0) { return $count }
    } catch { return }
    finally { if ($child) { $child.Dispose() } }
}

# Use forward slashes because the client's stdio command uses shell-style quoting.
$mcpCommand = '"{0}" "{1}"' -f $node.Replace('\', '/'), $bundle.Replace('\', '/')
$profileDir = Join-Path ([IO.Path]::GetTempPath()) ('codex-bridge-tunnel-' + [guid]::NewGuid().ToString('N'))
$profileFile = Join-Path $profileDir 'codex-bridge.yaml'
$envKey = 'CODEX_BRIDGE_TUNNEL_RUNTIME_KEY'
$savedKey = [Environment]::GetEnvironmentVariable($envKey, 'Process')
$bridgeEnvironment = @{}
$notificationKey = 'CODEX_BRIDGE_INTERACTIVE_NOTIFICATIONS'
foreach ($name in @('CODEX_BRIDGE_CLI', 'CODEX_BRIDGE_GIT', 'CODEX_BRIDGE_CONFIG', 'CODEX_BRIDGE_STATE', $notificationKey)) {
    $bridgeEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}

if ($ProjectConfig -and $ProjectConfig -notmatch '^[A-Za-z]:[\\/]') {
    throw 'ProjectConfig must be an absolute path.'
}
if ($StateDirectory -and $StateDirectory -notmatch '^[A-Za-z]:[\\/]') {
    throw 'StateDirectory must be an absolute path.'
}

try {
    # JSON is valid YAML and preserves the quotes in the stdio command on Windows PowerShell.
    $profile = @{
        config_version = 1
        control_plane = @{
            base_url = 'https://api.openai.com'
            tunnel_id = $TunnelId
            api_key = ('env:' + $envKey)
        }
        health = @{ listen_addr = '127.0.0.1:0' }
        admin_ui = @{ open_browser = $false }
        log = @{ level = 'info'; format = 'json' }
        mcp = @{ commands = @(@{ channel = 'main'; command = $mcpCommand }) }
    }
    [void][IO.Directory]::CreateDirectory($profileDir)
    [IO.File]::WriteAllText($profileFile, ($profile | ConvertTo-Json -Depth 6))

    if ($ProtectedKey) {
        $credential = [pscredential]::new('codex-bridge-tunnel', $ProtectedKey)
        [Environment]::SetEnvironmentVariable($envKey, $credential.GetNetworkCredential().Password, 'Process')
    } elseif (-not $savedKey) {
        $runtimeKey = Read-Host 'Runtime API key OpenAI Platform' -AsSecureString
        try {
            if ($runtimeKey.Length -eq 0) { throw 'An OpenAI Platform runtime API key is required.' }
            $credential = [pscredential]::new('codex-bridge-tunnel', $runtimeKey)
            [Environment]::SetEnvironmentVariable($envKey, $credential.GetNetworkCredential().Password, 'Process')
        } finally {
            $runtimeKey.Dispose()
        }
    }

    $env:CODEX_BRIDGE_CLI = $codex
    if ($ProjectConfig) { $env:CODEX_BRIDGE_CONFIG = $ProjectConfig }
    if ($StateDirectory) { $env:CODEX_BRIDGE_STATE = $StateDirectory }
    $interactive = !$Doctor -and [Environment]::UserInteractive -and [Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0
    [Environment]::SetEnvironmentVariable($notificationKey, $(if ($interactive) { '1' } else { $null }), 'Process')
    if ($Managed -or $Doctor) {
        if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'Use PowerShell 7 (pwsh) for managed operation.' }
        if (-not $ProtectedKey -or -not $ControlDirectory) { throw 'Managed operation requires the saved protected key and a control directory.' }
        $healthFile = Join-Path $ControlDirectory 'health-url.txt'
        $statusFile = Join-Path $ControlDirectory 'status.txt'
        $stopFile = Join-Path $ControlDirectory 'stop'
        $info = [Diagnostics.ProcessStartInfo]::new($client)
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.Environment.Clear()
        foreach ($name in @('PATH','PATHEXT','SYSTEMROOT','WINDIR','USERPROFILE','HOME','LOCALAPPDATA','APPDATA','TEMP','TMP',
            'CODEX_BRIDGE_CLI','CODEX_BRIDGE_GIT','CODEX_BRIDGE_CONFIG','CODEX_BRIDGE_STATE',$notificationKey,$envKey)) {
            $value = [Environment]::GetEnvironmentVariable($name, 'Process')
            if ($value) { $info.Environment[$name] = $value }
        }
        [Environment]::SetEnvironmentVariable($envKey, $savedKey, 'Process')
        foreach ($arg in @($(if ($Doctor) { 'doctor' } else { 'run' }), '--profile-file', $profileFile)) { $info.ArgumentList.Add($arg) }
        if ($Doctor) {
            $info.ArgumentList.Add('--explain')
            $info.RedirectStandardOutput = $true
            $info.RedirectStandardError = $true
            $diagnostic = [Diagnostics.Process]::Start($info)
            $info.Environment.Remove($envKey) | Out-Null
            $out = $diagnostic.StandardOutput.ReadToEndAsync()
            $err = $diagnostic.StandardError.ReadToEndAsync()
            if (-not $diagnostic.WaitForExit(45000)) { $diagnostic.Kill($true); throw 'Tunnel doctor timed out.' }
            $code = $diagnostic.ExitCode
            $details = $out.GetAwaiter().GetResult() + $err.GetAwaiter().GetResult()
            $diagnostic.Dispose()
            $category = if ($code -eq 0) { 'passed' }
                elseif ($details -match '(?i)\b(unauthorized|invalid[_ ](?:api[_ ])?key|forbidden|401|403)\b') { 'authorization' }
                elseif ($details -match '(?i)\b(no such host|timeout|network|connection refused|503|502)\b') { 'network_or_service' }
                else { 'configuration_or_local_mcp' }
            [pscustomobject]@{ DoctorExitCode = $code; Category = $category }
            return
        }
        $info.ArgumentList.Add('--health.url-file')
        $info.ArgumentList.Add($healthFile)
        # The native client handles poll reconnects and stdio worker recovery. The supervisor handles outer process loss.
        for ($attempt = 0; $attempt -lt 4; $attempt++) {
            if (Test-Path -LiteralPath $stopFile) { break }
            if (Test-Path -LiteralPath $healthFile) { Remove-Item -LiteralPath $healthFile }
            [IO.File]::WriteAllText($statusFile, 'starting')
            $child = [Diagnostics.Process]::Start($info)
            $unreadySince = [DateTime]::UtcNow
            try {
                while (-not $child.WaitForExit(3000)) {
                    $stop = Test-Path -LiteralPath $stopFile
                    $ready = $false
                    if (Test-Path -LiteralPath $healthFile -PathType Leaf) {
                        $url = ([string](Get-Content -LiteralPath $healthFile -Raw -ErrorAction SilentlyContinue)).Trim()
                        if ($url -match '^http://127\.0\.0\.1:[0-9]{1,5}/?$') {
                            try {
                                $probe = Invoke-WebRequest ($url.TrimEnd('/') + '/readyz') -TimeoutSec 3 -NoProxy -MaximumRedirection 0
                                $ready = $probe.StatusCode -eq 200
                            } catch {}
                        }
                    }
                    if ($ready) { $unreadySince = [DateTime]::UtcNow }
                    $status = if ($ready) { 'ready' } else { 'waiting_for_connection_or_worker' }
                    if ($stop -or (([DateTime]::UtcNow - $unreadySince).TotalSeconds -gt 120)) {
                        $active = Get-BridgeActivity
                        if ($null -ne $active -and $active -eq 0) { break }
                        $status = if ($null -eq $active) { 'activity_unverified' } else { 'waiting_for_active_operations' }
                    }
                    [IO.File]::WriteAllText($statusFile, $status)
                }
            } finally {
                if (-not $child.HasExited) { $child.Kill($true); [void]$child.WaitForExit(5000) }
                $child.Dispose()
            }
            if (Test-Path -LiteralPath $stopFile) { break }
            if ($attempt -lt 3) {
                [IO.File]::WriteAllText($statusFile, 'retry_wait')
                for ($delay = 0; $delay -lt (2 -shl $attempt); $delay++) {
                    if (Test-Path -LiteralPath $stopFile) { break }
                    Start-Sleep -Seconds 1
                }
            }
        }
        $status = if (Test-Path -LiteralPath $stopFile) { 'stopped' } else { 'retry_budget_exhausted' }
        [IO.File]::WriteAllText($statusFile, $status)
        return
    }

    Write-Host 'Codex Bridge Tunnel is starting. Keep this window open. Press Ctrl+C to stop.'
    & $client run --profile-file $profileFile
    if ($LASTEXITCODE -ne 0) { throw "Tunnel stopped with exit code $LASTEXITCODE." }
} finally {
    [Environment]::SetEnvironmentVariable($envKey, $savedKey, 'Process')
    foreach ($name in $bridgeEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $bridgeEnvironment[$name], 'Process')
    }
    if (Test-Path -LiteralPath $profileFile -PathType Leaf) { Remove-Item -LiteralPath $profileFile }
    if (Test-Path -LiteralPath $profileDir -PathType Container) { [IO.Directory]::Delete($profileDir) }
}
