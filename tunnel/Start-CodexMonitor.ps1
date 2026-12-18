[CmdletBinding()]
param([switch]$FromShortcut)

$ErrorActionPreference = 'Stop'
$monitor = Join-Path $PSScriptRoot 'CodexMonitor.mjs'
$url = 'http://127.0.0.1:8765/'

function Find-MonitorNode {
    if ($env:CODEX_MONITOR_NODE) {
        $candidates = @($env:CODEX_MONITOR_NODE)
    } else {
        $candidates = @(
            foreach ($directory in @($env:ProgramW6432, $env:ProgramFiles) | Select-Object -Unique) {
                if ($directory) { Join-Path $directory 'nodejs\node.exe' }
            }
            if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe' }
            if ($env:NVM_SYMLINK) { Join-Path $env:NVM_SYMLINK 'node.exe' }
            Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue |
                Select-Object -ExpandProperty Source
        )
    }

    $fallback = $null
    foreach ($candidate in $candidates | Select-Object -Unique) {
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        $node = (Resolve-Path -LiteralPath $candidate).ProviderPath
        if ([IO.Path]::GetExtension($node) -ne '.exe') { continue }
        try {
            $version = & $node --no-warnings -p "require('node:sqlite').DatabaseSync && process.versions.node" 2>$null
        } catch { continue }
        if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { continue }
        if ($env:CODEX_MONITOR_NODE -or $version -match '^24\.') { return $node }
        if (-not $fallback) { $fallback = $node }
    }
    if ($fallback) { return $fallback }
    throw 'Node.js with node:sqlite was not found. Set the user variable CODEX_MONITOR_NODE to the full path of a working node.exe (Node.js 24 recommended).'
}

function Test-MonitorIdentity {
    $request = [Net.HttpWebRequest][Net.WebRequest]::Create($url + 'health')
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 1000
    try {
        $response = $request.GetResponse()
        try {
            if ([int]$response.StatusCode -eq 204 -and
                $response.Headers['X-Codex-Monitor'] -ceq 'codex-bridge-monitor-v1') { return $true }
        } finally { $response.Dispose() }
    } catch [Net.WebException] {
        if ($_.Exception.Status -in @([Net.WebExceptionStatus]::ConnectFailure, [Net.WebExceptionStatus]::Timeout)) {
            return $false
        }
        if ($_.Exception.Response) { $_.Exception.Response.Dispose() }
    }
    throw 'Could not verify Codex Monitor on 127.0.0.1:8765. If an older monitor is running, close it from its own console and retry. Otherwise, check which application owns port 8765.'
}

$mutex = $null
$locked = $false
try {
    $mutex = [Threading.Mutex]::new($false, 'Local\CodexBridgeMonitor-8765')
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { return }

    if (-not (Test-MonitorIdentity)) {
        if (-not (Test-Path -LiteralPath $monitor -PathType Leaf)) {
            throw "Monitor script is missing at $monitor. Restore it and repair the desktop shortcut."
        }
        $node = Find-MonitorNode
        # Use the same trusted runtime and bundle selected by the tunnel launcher.
        # A missing or older bundle leaves quotas unavailable, without breaking tasks.
        if (-not $env:CODEX_MONITOR_BRIDGE_BUNDLE) {
            $bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/codex-bridge/dist/index.mjs'
            if (Test-Path -LiteralPath $bundle -PathType Leaf) {
                $env:CODEX_MONITOR_BRIDGE_BUNDLE = (Resolve-Path -LiteralPath $bundle).ProviderPath
            }
        }
        $installedConfig = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
        try {
            $bridge = (Get-Content -LiteralPath $installedConfig -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
            if (-not $env:CODEX_MONITOR_BRIDGE_NODE) {
                $runtimeNode = Join-Path (($bridge.env.PATH -split ';')[0]) 'node.exe'
                if (Test-Path -LiteralPath $runtimeNode -PathType Leaf) {
                    $env:CODEX_MONITOR_BRIDGE_NODE = (Resolve-Path -LiteralPath $runtimeNode).ProviderPath
                }
            }
            if (-not $env:CODEX_BRIDGE_CLI -and $bridge.env.CODEX_BRIDGE_CLI -and
                [IO.Path]::IsPathRooted($bridge.env.CODEX_BRIDGE_CLI) -and
                (Test-Path -LiteralPath $bridge.env.CODEX_BRIDGE_CLI -PathType Leaf)) {
                $env:CODEX_BRIDGE_CLI = (Resolve-Path -LiteralPath $bridge.env.CODEX_BRIDGE_CLI).ProviderPath
            }
        } catch { }
        $process = Start-Process -FilePath $node -ArgumentList ('"{0}"' -f $monitor) `
            -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
        try {
            $timer = [Diagnostics.Stopwatch]::StartNew()
            while (-not (Test-MonitorIdentity)) {
                if ($process.HasExited) {
                    throw "Codex Monitor exited with code $($process.ExitCode). Check port 8765 and run $monitor directly with $node to see the startup error."
                }
                if ($timer.ElapsedMilliseconds -ge 8000) {
                    throw 'Codex Monitor did not respond on port 8765 within 8 seconds. Check the port and try again.'
                }
                Start-Sleep -Milliseconds 150
            }
        } finally { $process.Dispose() }
    }

    Start-Process $url
} catch {
    if (-not $FromShortcut) { throw }
    Write-Host "Codex Monitor: $($_.Exception.Message)" -ForegroundColor Red
    [void](Read-Host 'Press Enter to close')
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
