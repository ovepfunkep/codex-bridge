[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Start','Stop','Restart','Status','Doctor','InstallStartup','UninstallStartup','ForgetKey','Run',
        'PlanCandidate','ActivateCandidate','RollbackCandidate')]
    [string]$Action = 'Status',
    [string]$CandidateDirectory,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$ReceiptSha256,
    [switch]$OwnerApproved,
    [switch]$StartAfter
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'Use PowerShell 7: pwsh -File Manage-CodexBridgeTunnel.ps1 Status' }
$directory = Join-Path $env:LOCALAPPDATA 'CodexBridge'
$control = Join-Path $directory 'manager'
$idFile = Join-Path $directory 'tunnel-id.txt'
$keyFile = Join-Path $directory 'tunnel-key.dpapi'
$stopFile = Join-Path $control 'stop'
$statusFile = Join-Path $control 'status.txt'
$client = Join-Path $PSScriptRoot 'tunnel-client.exe'
$launcher = Join-Path $PSScriptRoot 'Start-CodexBridgeTunnel.ps1'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$mutexName = 'Local\CodexBridgeTunnel-' + $user.User.Value
$taskName = 'Codex Bridge Tunnel - ' + $user.User.Value

function ClientProcess {
    @(Get-Process -Name 'tunnel-client' -ErrorAction SilentlyContinue | Where-Object Path -EQ $client)
}

function ManagerRunning {
    $pidFile = Join-Path $control 'manager.pid'
    if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) { return $false }
    $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($raw -notmatch '^\d{1,10}$') { return $false }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$raw" -ErrorAction SilentlyContinue
    return [bool]($process -and $process.Name -eq 'pwsh.exe' -and
        $process.CommandLine -match [regex]::Escape($PSCommandPath) -and
        $process.CommandLine -match '(?i)-Action\s+Run(?:\s|$)')
}

function NeedSavedConfiguration {
    if (-not (Test-Path -LiteralPath $client -PathType Leaf)) { throw 'Tunnel client is missing.' }
    if (-not (Test-Path -LiteralPath $idFile -PathType Leaf) -or -not (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
        throw 'Save the existing tunnel ID and protected key using Start-CodexBridgeTunnelShortcut.ps1 -Setup.'
    }
    if ((Get-Content -LiteralPath $idFile -Raw).Trim() -notmatch '^tunnel_[a-zA-Z0-9]+$') { throw 'Saved tunnel ID is invalid.' }
}

function RunWithKey([switch]$Doctor) {
    NeedSavedConfiguration
    [void][IO.Directory]::CreateDirectory($control)
    Import-Module -Name (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
    try { $key = ConvertTo-SecureString ((Get-Content -LiteralPath $keyFile -Raw).Trim()) }
    catch { throw 'Windows could not decrypt the saved key for this user. Use the shortcut with -Setup.' }
    try {
        $id = (Get-Content -LiteralPath $idFile -Raw).Trim()
        if ($Doctor) { & $launcher -TunnelId $id -Doctor -ControlDirectory $control -ProtectedKey $key; return }
        $mutex = [Threading.Mutex]::new($false, $mutexName)
        $locked = $false
        try {
            try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
            if (-not $locked -or @(ClientProcess).Count) { throw 'The existing tunnel is already open.' }
            if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
            $pidFile = Join-Path $control 'manager.pid'
            [IO.File]::WriteAllText($pidFile, [string]$PID)
            try { & $launcher -TunnelId $id -Managed -ControlDirectory $control -ProtectedKey $key }
            finally { Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue }
        } finally {
            if ($locked) { $mutex.ReleaseMutex() }
            $mutex.Dispose()
        }
    } finally { $key.Dispose() }
}

$pwsh = Join-Path $PSHOME 'pwsh.exe'
$arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Action Run' -f $PSCommandPath

function StartManaged {
    if (ManagerRunning) { Write-Output 'Tunnel manager is already running.'; return }
    if (@(ClientProcess).Count) { throw 'Stop the original tunnel window before switching to managed mode.' }
    NeedSavedConfiguration
    Start-Process -FilePath $pwsh -ArgumentList $arguments -WindowStyle Hidden
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if (ManagerRunning) { Write-Output 'Tunnel manager started. Check Status for readiness.'; return }
    }
    throw 'Tunnel manager did not start. Run Doctor.'
}

function StopManaged {
    if (-not (ManagerRunning)) {
        if (@(ClientProcess).Count) { throw 'Stop the unmanaged tunnel from its original window.' }
        return
    }
    [IO.File]::WriteAllText($stopFile, 'stop')
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if (-not (ManagerRunning)) { return }
    }
    throw 'Stop requested. The manager is waiting for local Bridge operations or a bounded activity probe.'
}

function Assert-MaintenancePath([string]$Path, [bool]$Directory) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($Path) -cne $Path -or
        [IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -ne 'Fixed') { throw 'Maintenance requires a canonical path on a fixed drive.' }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item -is [IO.DirectoryInfo]) -ne $Directory) { throw 'Unexpected maintenance file type.' }
    for ($cursor = $item; $null -ne $cursor; $cursor = $(if ($cursor -is [IO.DirectoryInfo]) {$cursor.Parent} else {$cursor.Directory})) {
        if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint -or $cursor.LinkType) {
            throw 'Linked maintenance paths are forbidden.'
        }
    }
}

function Get-MaintenanceHash([string]$File, [long]$Limit = 64MB) {
    Assert-MaintenancePath $File $false
    if ((Get-Item -LiteralPath $File).Length -gt $Limit) { throw 'Maintenance file exceeds the byte limit.' }
    (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Read-MaintenanceReceipt([string]$Directory, [string]$Expected) {
    Assert-MaintenancePath $Directory $true
    $path = Join-Path $Directory 'candidate.json'
    if ((Get-MaintenanceHash $path 4096) -cne $Expected) { throw 'Candidate receipt digest mismatch.' }
    $bytes = [IO.File]::ReadAllBytes($path)
    if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() -cne $Expected) {
        throw 'Candidate receipt changed during verification.'
    }
    $receipt = [Text.UTF8Encoding]::new($false,$true).GetString($bytes) | ConvertFrom-Json -AsHashtable
    if ($receipt -isnot [System.Collections.IDictionary] -or $receipt.Count -ne 6 -or
        $receipt.format -cne 'codex-bridge-bundle-candidate-v1' -or $receipt.bridgeVersion -cnotmatch '^\d+\.\d+\.\d+(?:-rc\.\d+)?$' -or
        $receipt.bundleSha256 -ceq $receipt.baseBundleSha256) { throw 'Invalid bundle candidate receipt.' }
    foreach ($key in 'bundleSha256','baseBundleSha256','addonSha256','sourceSha256') {
        if ($receipt[$key] -isnot [string] -or $receipt[$key] -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid candidate digest.' }
    }
    return $receipt
}

function Set-MaintenanceBundle([string]$Source, [string]$Target, [string]$Before, [string]$After, [string]$Backup) {
    if ((Get-MaintenanceHash $Target) -cne $Before -or (Get-MaintenanceHash $Source) -cne $After) {
        throw 'Installed base or candidate bundle digest differs from the receipt.'
    }
    if ($Backup -and (Test-Path -LiteralPath $Backup)) { throw 'This receipt already has a backup. Inspect or roll back the existing transaction.' }
    $stage = Join-Path (Split-Path -Parent $Target) ('.bridge-candidate-' + [guid]::NewGuid().ToString('N'))
    try {
        $stream = [IO.File]::Open($stage,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try {
            $inputFile = [IO.File]::OpenRead($Source)
            try { $inputFile.CopyTo($stream) } finally { $inputFile.Dispose() }
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if ((Get-MaintenanceHash $stage) -cne $After -or (Get-MaintenanceHash $Target) -cne $Before) {
            throw 'Bundle bytes changed before replacement.'
        }
        if ($Backup) { [IO.File]::Replace($stage,$Target,$Backup) }
        else { [IO.File]::Replace($stage,$Target,[NullString]::Value) }
        if ((Get-MaintenanceHash $Target) -cne $After -or ($Backup -and (Get-MaintenanceHash $Backup) -cne $Before)) {
            throw 'Replacement or backup could not be verified.'
        }
    } finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage } }
}

function Invoke-MaintenanceNode([string]$Node, [string[]]$Arguments) {
    $start = [Diagnostics.ProcessStartInfo]::new($Node)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $null = $start.Environment.Remove('NODE_OPTIONS')
    $null = $start.Environment.Remove('NODE_PATH')
    $null = $start.Environment.Remove('CODEX_BRIDGE_TUNNEL_RUNTIME_KEY')
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    $child = [Diagnostics.Process]::Start($start)
    try {
        $output = $child.StandardOutput.ReadToEndAsync()
        $null = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit(8000)) {
            $child.Kill($true)
            $null = $child.WaitForExit(3000)
            throw 'Local Bridge maintenance probe timed out.'
        }
        if ($child.ExitCode -ne 0) { throw 'Local Bridge maintenance probe failed.' }
        return $output.GetAwaiter().GetResult().Trim()
    } finally { $child.Dispose() }
}

function Assert-MaintenanceActivity([string]$Node, [string]$StateDirectory) {
    $probe = @'
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const state = process.argv[1];
const checks = [
  ['tasks.sqlite', "SELECT 1 FROM tasks WHERE state IN ('running','cancelling') LIMIT 1"],
  ['engineering.sqlite', "SELECT 1 FROM check_runs WHERE state IN ('running','queued','queued_v2') OR json_extract(result,'$.cleanupPending')=1 OR json_extract(result,'$.recoveryPending')=1 OR json_extract(result,'$.workerClosed')=0 LIMIT 1"],
  ['engineering.sqlite', "SELECT 1 FROM direct_reservations LIMIT 1"],
];
let active = false;
for (const [file, query] of checks) {
  const path = join(state, file);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) continue;
  if (!stat.isFile() || stat.nlink !== 1) process.exit(1);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  try { active = Boolean(db.prepare(query).get()) || active; }
  finally { db.close(); }
}
console.log(active ? 'busy' : 'idle');
'@
    if ((Invoke-MaintenanceNode $Node @('--input-type=module','-e',$probe,$StateDirectory)) -cne 'idle') {
        throw 'Active or unreconciled Bridge tasks or checks prevent maintenance.'
    }
}

function Assert-MaintenanceIdle([string]$Node, [string]$Target, [string]$StateDirectory) {
    if ((ManagerRunning) -or @(ClientProcess).Count -or (Get-CimInstance Win32_Process -ErrorAction Stop |
        Where-Object { $_.CommandLine -and $_.Name -match '^node(\.exe)?$' -and
            $_.CommandLine.Replace('/','\').IndexOf($Target,[StringComparison]::OrdinalIgnoreCase) -ge 0 })) {
        throw 'Close the existing managed tunnel and any direct Bridge session before maintenance.'
    }
    Assert-MaintenanceActivity $Node $StateDirectory
}

function Invoke-CandidateMaintenance {
    if (!$CandidateDirectory -or !$ReceiptSha256) { throw 'Supply the prepared candidate directory and separately reviewed receipt SHA-256.' }
    $receipt = Read-MaintenanceReceipt $CandidateDirectory $ReceiptSha256
    $target = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins\codex-bridge\dist\index.mjs'
    $addon = Join-Path (Split-Path -Parent $target) 'windows-job-host.node'
    $candidate = Join-Path $CandidateDirectory 'index.mjs'
    $backup = $target + '.backup-' + $ReceiptSha256
    $base = $receipt.baseBundleSha256
    $next = $receipt.bundleSha256
    if ((Get-MaintenanceHash $addon) -cne $receipt.addonSha256) { throw 'The installed native addon differs from the candidate build pin.' }
    $restoring = $Action -eq 'RollbackCandidate'
    if (!$restoring -and ((Get-MaintenanceHash $candidate) -cne $next -or (Get-MaintenanceHash $target) -cne $base)) {
        throw 'Stale receipt or changed candidate. Verify the current bundle and prepare a new candidate.'
    }
    if ($Action -eq 'PlanCandidate') {
        [pscustomobject]@{Version=$receipt.bridgeVersion; ReceiptSha256=$ReceiptSha256; Target=$target; BaseMatches=$true}
        return
    }
    if (!$OwnerApproved -or [Console]::IsInputRedirected) { throw 'Use an interactive owner terminal and explicitly approve this receipt.' }
    if (!$PSCmdlet.ShouldProcess($target, "$Action for $ReceiptSha256")) { return }
    # Resolve the Node runtime through the existing owner-installed launcher configuration.
    $config = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
    $registered = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
    $node = Join-Path (($registered.env.PATH -split ';')[0]) 'node.exe'
    Assert-MaintenancePath $node $false
    $state = if ($env:CODEX_BRIDGE_STATE) { $env:CODEX_BRIDGE_STATE }
        else { Join-Path $env:USERPROFILE '.codex-bridge' }
    Assert-MaintenancePath $state $true
    if ($StartAfter) { NeedSavedConfiguration }
    $exclusive = [Threading.Mutex]::new($false, $mutexName + '-Maintenance')
    $launchLock = [Threading.Mutex]::new($false, $mutexName)
    $held = $false
    $launchHeld = $false
    try {
        try { $held = $exclusive.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { throw 'Another owner maintenance operation is active.' }
        try { $launchHeld = $launchLock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $launchHeld = $true }
        if (!$launchHeld) { throw 'Close the managed tunnel before maintenance.' }
        Assert-MaintenanceIdle $node $target $state
        if ($restoring) {
            if ((Get-MaintenanceHash $target) -cne $base) { Set-MaintenanceBundle $backup $target $next $base '' }
        } else {
            try {
                Set-MaintenanceBundle $candidate $target $base $next $backup
                $version = (Invoke-MaintenanceNode $node @($target,'maintenance-probe') | ConvertFrom-Json).bridgeVersion
                if ($version -cne $receipt.bridgeVersion) { throw 'The installed candidate reported a different version.' }
            } catch {
                if ((Test-Path -LiteralPath $backup) -and (Get-MaintenanceHash $target) -ceq $next) {
                    Assert-MaintenanceIdle $node $target $state
                    Set-MaintenanceBundle $backup $target $next $base ''
                }
                throw
            }
        }
        if ($StartAfter) {
            $launchLock.ReleaseMutex()
            $launchHeld = $false
            $started = [DateTime]::UtcNow
            StartManaged
            $deadline = $started.AddSeconds(35)
            do {
                if ((ManagerRunning) -and (Test-Path -LiteralPath $statusFile -PathType Leaf) -and
                    (Get-Item -LiteralPath $statusFile).LastWriteTimeUtc -ge $started -and
                    (Get-Content -LiteralPath $statusFile -Raw).Trim() -ceq 'ready') { return }
                Start-Sleep -Milliseconds 500
            } while ([DateTime]::UtcNow -lt $deadline)
            throw 'The bundle passed its local probe, but connector readiness timed out. Inspect Status or use the pinned rollback once idle.'
        }
    } finally {
        if ($launchHeld) { $launchLock.ReleaseMutex() }
        if ($held) { $exclusive.ReleaseMutex() }
        $launchLock.Dispose()
        $exclusive.Dispose()
    }
}

switch ($Action) {
    { $_ -in 'PlanCandidate','ActivateCandidate','RollbackCandidate' } { Invoke-CandidateMaintenance }
    'Run' { RunWithKey }
    'Status' {
        $managed = ManagerRunning
        $running = @(ClientProcess).Count
        [pscustomobject]@{
            InstalledClient = Test-Path -LiteralPath $client -PathType Leaf
            ProtectedKeySaved = Test-Path -LiteralPath $keyFile -PathType Leaf
            Managed = $managed
            ClientProcesses = $running
            State = if ($managed -and (Test-Path -LiteralPath $statusFile -PathType Leaf)) { (Get-Content -LiteralPath $statusFile -Raw).Trim() }
                elseif ($running) { 'unmanaged_running' } else { 'stopped' }
        }
    }
    'Doctor' { RunWithKey -Doctor }
    'Start' { StartManaged }
    'Stop' { StopManaged }
    'Restart' { StopManaged; StartManaged }
    'InstallStartup' {
        NeedSavedConfiguration
        if ($PSCmdlet.ShouldProcess($user.Name, 'Start the existing tunnel at Windows sign-in')) {
            $start = New-ScheduledTaskAction -Execute $pwsh -Argument $arguments
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
            $principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
            $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
            Register-ScheduledTask -TaskName $taskName -Action $start -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        }
    }
    'UninstallStartup' {
        if (($null -ne (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) -and $PSCmdlet.ShouldProcess($taskName, 'Remove startup')) {
            Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
        }
    }
    'ForgetKey' {
        if ((ManagerRunning) -or @(ClientProcess).Count) { throw 'Stop the existing tunnel before deleting its saved key.' }
        if ((Test-Path -LiteralPath $keyFile) -and $PSCmdlet.ShouldProcess($user.Name, 'Delete the saved DPAPI key')) {
            Remove-Item -LiteralPath $keyFile
        }
    }
}
