[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Start','Stop','Restart','Status','Doctor','InstallStartup','UninstallStartup','ForgetKey','Run',
        'PlanCandidate','ActivateCandidate','RollbackCandidate','ApplyMaintenanceRequest','RollbackMaintenanceRequest')]
    [string]$Action = 'Status',
    [string]$CandidateDirectory,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$ReceiptSha256,
    [ValidatePattern('^[a-f0-9]{64}$')][string]$RequestId,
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

function Read-MaintenanceJson([string]$Path, [string]$Expected) {
    Assert-MaintenancePath $Path $false
    $stream = [IO.File]::OpenRead($Path)
    try {
        if ($stream.Length -gt 4096) { throw 'Maintenance record exceeds the byte limit.' }
        $bytes = [byte[]]::new($stream.Length)
        $stream.ReadExactly($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
    if ($Expected -and [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant() -cne $Expected) {
        throw 'Maintenance record digest differs from the reviewed pin.'
    }
    return ([Text.UTF8Encoding]::new($false,$true).GetString($bytes) | ConvertFrom-Json -AsHashtable)
}

function Read-MaintenanceReceipt([string]$Directory, [string]$Expected) {
    Assert-MaintenancePath $Directory $true
    $receipt = Read-MaintenanceJson (Join-Path $Directory 'candidate.json') $Expected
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

function Assert-MaintenanceBundleIdentity([string]$Node, [string]$Bundle, $Receipt) {
    $identity = Invoke-MaintenanceNode $Node @($Bundle,'maintenance-probe') | ConvertFrom-Json
    if ($identity.bridgeVersion -cne $Receipt.bridgeVersion) { throw 'The candidate reported a different version.' }
    if ($identity.addonSha256 -cne $Receipt.addonSha256) { throw 'The candidate bundle has a missing or mismatched compiled native addon pin.' }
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

function Assert-MaintenanceActivity([string]$Node, [string]$StateDirectory, $Approval, [string]$BundleHash, $LegacyEvidence) {
    $probe = @'
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const state = process.argv[1];
const checks = [
  ['tasks.sqlite', "SELECT 1 FROM tasks WHERE state IN ('running','cancelling') LIMIT 1"],
  ['engineering.sqlite', "SELECT 1 FROM check_runs WHERE state IN ('running','cancelling','queued','queued_v2') OR json_extract(result,'$.cleanupPending')=1 OR json_extract(result,'$.recoveryPending')=1 OR json_extract(result,'$.containerCleanupConfirmed')=0 LIMIT 1"],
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
const path = join(state, 'engineering.sqlite');
const legacy = process.argv[4] ? JSON.parse(process.argv[4]) : null;
const recovered = [];
if (!active && lstatSync(path, {throwIfNoEntry:false})) {
  const db = new DatabaseSync(path, {readOnly:!legacy, timeout:1000});
  const rows = () => db.prepare("SELECT id,state,spec,started,finished,pid,result,stdout,stderr FROM check_runs WHERE json_extract(result,'$.workerClosed')=0").all();
  const rowDigest = row => createHash('sha256').update(JSON.stringify(row)).digest('hex');
  try {
    if (legacy) db.exec("BEGIN IMMEDIATE");
    if (legacy) db.exec(`CREATE TABLE IF NOT EXISTS check_executor_reconciliations(
      check_id TEXT PRIMARY KEY REFERENCES check_runs(id), result_digest TEXT NOT NULL,
      base_bundle_sha256 TEXT NOT NULL, method TEXT NOT NULL, verified_at INTEGER NOT NULL)`);
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='check_executor_reconciliations'").get();
    for (const row of rows()) {
      const digest = rowDigest(row);
      const receipt = table && db.prepare('SELECT result_digest,method FROM check_executor_reconciliations WHERE check_id=?').get(row.id);
      if (receipt?.result_digest === digest && ['rc49_unpinned_adapter_never_launched','historical_supervised_prelaunch'].includes(receipt.method)) continue;
      const spec = JSON.parse(row.spec), result = JSON.parse(row.result);
      const engine = typeof spec.enginePath === 'string' ? win32.normalize(spec.enginePath).toLowerCase() : '';
      const eligible = legacy && !receipt && row.state === 'unavailable' && row.pid === null &&
        Number.isSafeInteger(row.started) && Number.isSafeInteger(row.finished) &&
        row.started >= legacy.baseLastWriteMs && row.finished >= row.started && row.finished <= legacy.observedAt &&
        !row.stdout && !row.stderr && spec.backend === 'app-server' && result.backend === 'app-server' &&
        result.stage === 'unavailable' && result.cleanupPending === false && result.workerClosed === false &&
        result.recoveryPending !== true && result.containerCleanupConfirmed !== false &&
        result.exitCode === undefined && result.reason === 'The pinned Windows Job supervisor could not start.' &&
        win32.isAbsolute(engine) && win32.basename(engine) === 'codex.exe' &&
        !legacy.runningCodex.some(path => win32.normalize(path).toLowerCase() === engine);
      // Legacy interrupted rows conservatively wrote workerClosed=false even during staging.
      const timings = Object.keys(result.timingsMs ?? {});
      const folder = join(state,'build-checks',row.id);
      const historical = legacy?.historical && !receipt && row.state === 'unavailable' && row.pid === null &&
        /^[a-f0-9-]{36}$/.test(row.id) && Number.isSafeInteger(row.started) &&
        Number.isSafeInteger(row.finished) && row.finished >= row.started && row.finished <= legacy.observedAt &&
        !row.stdout && !row.stderr && spec.backend === 'app-server' && result.backend === 'app-server' &&
        ['typecheck','unit-tests','web-build'].includes(spec.recipe) &&
        result.stage === 'unavailable' && result.reason === 'Bridge stopped before confirming the result.' &&
        result.workerClosed === false && result.exitCode === undefined && !result.cleanupPending &&
        !result.recoveryPending && result.containerCleanupConfirmed !== false &&
        timings.length > 0 && timings.every(key => ['validating','capturing','copying_snapshot','provisioning_dependencies'].includes(key)) &&
        win32.isAbsolute(engine) && win32.basename(engine) === 'codex.exe' &&
        !legacy.runningCodex.some(path => win32.normalize(path).toLowerCase() === engine) &&
        !legacy.runningChecks.some(line => line.toLowerCase().includes(row.id)) &&
        !lstatSync(join(folder,'command-home'),{throwIfNoEntry:false});
      if (!eligible && !historical) { active = true; continue; }
      db.prepare('INSERT INTO check_executor_reconciliations VALUES(?,?,?,?,?)')
        .run(row.id, digest, legacy.bundleSha256, historical ? 'historical_supervised_prelaunch' : 'rc49_unpinned_adapter_never_launched', legacy.observedAt);
      recovered.push(row.id);
    }
    if (legacy) db.exec('COMMIT');
  } finally { db.close(); }
}
console.log(JSON.stringify({state:active?'busy':'idle',recovered}));
if (!active && process.argv[2] && process.argv[2] !== 'null') {
  const approval = JSON.parse(process.argv[2]);
  const path = join(state, 'engineering.sqlite');
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
  let source;
  try {
    for (const [id, recipe] of [[approval.buildRunId, 'bridge-build'], [approval.coreRunId, 'bridge-tests-core'],
      [approval.regressionRunId, 'bridge-tests']]) {
      const row = db.prepare("SELECT root, workspace, spec, result FROM check_runs WHERE id=? AND project='codex-bridge' AND state='completed'").get(id);
      if (!row) process.exit(1);
      const spec = JSON.parse(row.spec), result = JSON.parse(row.result);
      const revision = JSON.stringify([row.root, row.workspace, spec.revision, spec.head]);
      if (spec.recipe !== recipe || spec.backend !== 'app-server' || spec.executionMode === 'direct' || spec.taskId ||
          !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(spec.head ?? '') || (source !== undefined && source !== revision) ||
          result?.exitCode !== 0 || result.sourceChanged !== false || result.workerClosed !== true ||
          result.checkedSourceHash !== approval.checkedSourceHash) process.exit(1);
      source = revision;
      if (recipe === 'bridge-build' && !result.artifacts?.some(artifact => artifact.name === 'codex-bridge.mjs' &&
          artifact.checksum === process.argv[3] && artifact.sourceHash === approval.checkedSourceHash &&
          artifact.head === spec.head)) process.exit(1);
    }
  } finally { db.close(); }
}
'@
    $probeArgs = @('--input-type=module','-e',$probe,$StateDirectory)
    if ($Approval -or $LegacyEvidence) {
        $probeArgs += @($(if ($Approval) { $Approval | ConvertTo-Json -Compress } else { 'null' }), $BundleHash)
    }
    if ($LegacyEvidence) { $probeArgs += ($LegacyEvidence | ConvertTo-Json -Compress) }
    $outcome = Invoke-MaintenanceNode $Node $probeArgs | ConvertFrom-Json
    foreach ($id in $outcome.recovered) { Write-Host "Recorded no-launch reconciliation for check $id." }
    if ($outcome.state -cne 'idle') {
        throw 'Active or unreconciled Bridge tasks or checks prevent maintenance.'
    }
}

function Assert-MaintenanceIdle([string]$Node, [string]$Target, [string]$StateDirectory, $Approval, [string]$BundleHash, [string]$LegacyBase) {
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    if ((ManagerRunning) -or @(ClientProcess).Count -or ($processes |
        Where-Object { $_.CommandLine -and $_.Name -match '^node(\.exe)?$' -and
            $_.CommandLine.Replace('/','\').IndexOf($Target,[StringComparison]::OrdinalIgnoreCase) -ge 0 })) {
        throw 'Close the existing managed tunnel and any direct Bridge session before maintenance.'
    }
    $legacy = $null
    if ($LegacyBase -and (Get-MaintenanceHash $Target) -ceq $LegacyBase) {
        $baseInfo = Invoke-MaintenanceNode $Node @($Target,'maintenance-probe') | ConvertFrom-Json
        $baseText = [IO.File]::ReadAllText($Target)
        # RC49 compiled an empty addon pin into the recorded base. Its launcher
        # rejects that pin before native launch, including the historical checks.
        if ($baseInfo.bridgeVersion -ceq '1.7.0-rc.49' -and
            $baseText -cmatch 'function windowsJobAddonDigest\(\) \{\s*return true \? "" : "";\s*\}') {
            $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
            $codex = @($processes | Where-Object Name -ieq 'codex.exe')
            if (!($processes | Where-Object Name -ieq 'WindowsJobSupervisor.exe') -and
                !($codex | Where-Object { !$_.ExecutablePath })) {
                $stamp = (Get-Item -LiteralPath $Target).LastWriteTimeUtc
                $legacy = [ordered]@{ bundleSha256=$LegacyBase; baseLastWriteMs=([DateTimeOffset]$stamp).ToUnixTimeMilliseconds()
                    observedAt=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); runningCodex=@($codex | ForEach-Object ExecutablePath) }
            }
        }
    }
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $codex = @($processes | Where-Object Name -ieq 'codex.exe')
    if (!($processes | Where-Object Name -ieq 'WindowsJobSupervisor.exe') -and
        !($codex | Where-Object { !$_.ExecutablePath })) {
        if (!$legacy) {
            $legacy = [ordered]@{ bundleSha256=(Get-MaintenanceHash $Target)
                observedAt=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); runningCodex=@($codex | ForEach-Object ExecutablePath) }
        }
        $legacy['historical'] = $true
        $legacy['runningChecks'] = @($processes | Where-Object CommandLine | ForEach-Object CommandLine |
            ForEach-Object { [regex]::Matches($_, '(?i)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}') | ForEach-Object Value })
    }
    Assert-MaintenanceActivity $Node $StateDirectory $Approval $BundleHash $legacy
}

function Read-MaintenanceRequest([string]$Inbox, [string]$Id) {
    $approval = Read-MaintenanceJson (Join-Path $Inbox 'approval.json') $Id
    if ($approval -isnot [System.Collections.IDictionary] -or $approval.Count -ne 7 -or
        $approval.bridgeVersion -isnot [string] -or $approval.bridgeVersion -cnotmatch '^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-rc\.\d{1,8})?$') {
        throw 'Invalid owner maintenance approval.'
    }
    foreach ($key in 'receiptSha256','sourceSha256','checkedSourceHash') {
        if ($approval[$key] -isnot [string] -or $approval[$key] -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid owner digest.' }
    }
    foreach ($key in 'buildRunId','coreRunId','regressionRunId') {
        if ($approval[$key] -isnot [string] -or $approval[$key] -cnotmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') { throw 'Invalid owner check ID.' }
    }
    $request = Read-QueuedMaintenanceRequest $Inbox $Id
    foreach ($key in 'receiptSha256','bridgeVersion','buildRunId') {
        if ($request[$key] -isnot [string] -or $request[$key] -cne $approval[$key]) { throw 'The request differs from the owner approval.' }
    }
    return $approval
}

function Read-QueuedMaintenanceRequest([string]$Inbox, [string]$Id) {
    $request = Read-MaintenanceJson (Join-Path $Inbox "requests\$Id.json")
    if ($request -isnot [System.Collections.IDictionary] -or $request.Count -ne 3) { throw 'Invalid maintenance request.' }
    return $request
}

function Write-MaintenanceOutcome([string]$Path, [string]$State, [string]$Health) {
    $parent = Split-Path -Parent $Path
    Assert-MaintenancePath $parent $true
    $stage = Join-Path $parent ('.bridge-outcome-' + [guid]::NewGuid().ToString('N'))
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes((@{state=$State; health=$Health} | ConvertTo-Json -Compress))
        $file = [IO.File]::Open($stage,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $file.Write($bytes); $file.Flush($true) } finally { $file.Dispose() }
        [IO.File]::Move($stage,$Path)
    } finally { if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage } }
}

function Invoke-CandidateMaintenance {
    $queued = $Action -in 'ApplyMaintenanceRequest','RollbackMaintenanceRequest'
    $restoring = $Action -in 'RollbackCandidate','RollbackMaintenanceRequest'
    if ($queued) {
        if (!$RequestId -or $RequestId -cnotmatch '^[a-f0-9]{64}$' -or $CandidateDirectory -or
            ($restoring -and $ReceiptSha256 -cnotmatch '^[a-f0-9]{64}$') -or (!$restoring -and $ReceiptSha256) -or
            !$OwnerApproved -or [Console]::IsInputRedirected) { throw 'Use an interactive owner terminal with the reviewed request ID, explicit approval, and the receipt pin for rollback.' }
        $inbox = Join-Path $env:USERPROFILE '.codex-bridge-maintenance'
        $CandidateDirectory = Join-Path $inbox 'candidate'
        if ($restoring) {
            $request = Read-QueuedMaintenanceRequest $inbox $RequestId
            if ($request.receiptSha256 -cne $ReceiptSha256) { throw 'The rollback receipt differs from the original request.' }
        } else {
            $approval = Read-MaintenanceRequest $inbox $RequestId
            $ReceiptSha256 = $approval.receiptSha256
        }
        $startedPath = Join-Path $inbox "results\$RequestId.started.json"
        $resultPath = Join-Path $inbox "results\$RequestId.result.json"
        $rollbackPath = Join-Path $inbox "results\$RequestId.rollback.json"
    }
    if (!$CandidateDirectory -or !$ReceiptSha256) { throw 'Supply the prepared candidate directory and separately reviewed receipt SHA-256.' }
    $receipt = Read-MaintenanceReceipt $CandidateDirectory $ReceiptSha256
    if ($queued -and !$restoring -and ($receipt.bridgeVersion -cne $approval.bridgeVersion -or $receipt.sourceSha256 -cne $approval.sourceSha256)) {
        throw 'The candidate receipt differs from the approved version or source.'
    }
    $target = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins\codex-bridge\dist\index.mjs'
    $addon = Join-Path (Split-Path -Parent $target) 'windows-job-host.node'
    $candidate = Join-Path $CandidateDirectory 'index.mjs'
    $backup = $target + '.backup-' + $ReceiptSha256
    $base = $receipt.baseBundleSha256
    $next = $receipt.bundleSha256
    if ((Get-MaintenanceHash $addon) -cne $receipt.addonSha256) { throw 'The installed native addon differs from the candidate build pin.' }
    $state = if ($env:CODEX_BRIDGE_STATE) { $env:CODEX_BRIDGE_STATE }
        else { Join-Path $env:USERPROFILE '.codex-bridge' }
    if ($queued -and !$restoring) { $candidate = Join-Path $state ('build-checks\' + $approval.buildRunId + '\artifacts\codex-bridge.mjs') }
    if (!$restoring -and ((Get-MaintenanceHash $candidate) -cne $next -or (Get-MaintenanceHash $target) -cne $base)) {
        throw 'Stale receipt or changed candidate. Verify the current bundle and prepare a new candidate.'
    }
    # Resolve the Node runtime through the existing owner-installed launcher configuration.
    $config = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
    $registered = (Get-Content -LiteralPath $config -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
    $node = Join-Path (($registered.env.PATH -split ';')[0]) 'node.exe'
    Assert-MaintenancePath $node $false
    if (!$restoring) { Assert-MaintenanceBundleIdentity $node $candidate $receipt }
    if ($Action -eq 'PlanCandidate') {
        [pscustomobject]@{Version=$receipt.bridgeVersion; ReceiptSha256=$ReceiptSha256; Target=$target; BaseMatches=$true}
        return
    }
    if (!$OwnerApproved -or [Console]::IsInputRedirected) { throw 'Use an interactive owner terminal and explicitly approve this receipt.' }
    if (!$PSCmdlet.ShouldProcess($target, "$Action for $ReceiptSha256")) { return }
    Assert-MaintenancePath $state $true
    if ($StartAfter) { NeedSavedConfiguration }
    $exclusive = [Threading.Mutex]::new($false, $mutexName + '-Maintenance')
    $launchLock = [Threading.Mutex]::new($false, $mutexName)
    $held = $false
    $launchHeld = $false
    $claimed = $false
    $restored = $false
    $restoredAfterProbe = $false
    try {
        try { $held = $exclusive.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) { throw 'Another owner maintenance operation is active.' }
        try { $launchHeld = $launchLock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $launchHeld = $true }
        if (!$launchHeld) { throw 'Close the managed tunnel before maintenance.' }
        $checkApproval = if ($queued -and !$restoring) { $approval }
        Assert-MaintenanceIdle $node $target $state $checkApproval $next $(if (!$restoring) { $base })
        if ($queued) {
            if ((Get-MaintenanceHash $addon) -cne $receipt.addonSha256) { throw 'The installed native addon changed.' }
            if ($restoring) {
                if (Test-Path -LiteralPath $rollbackPath) { return }
                $null = Get-MaintenanceHash $startedPath 4096
            } else {
                $null = Read-MaintenanceRequest $inbox $RequestId
                if ((Get-MaintenanceHash $candidate) -cne $next -or (Get-MaintenanceHash $target) -cne $base) {
                    throw 'Stale receipt or changed registered build artifact.'
                }
                Write-MaintenanceOutcome $startedPath 'starting' 'unconfirmed'
                $claimed = $true
            }
        }
        if ($restoring) {
            if ((Get-MaintenanceHash $target) -cne $base) { Set-MaintenanceBundle $backup $target $next $base '' }
            $restored = $true
        } else {
            try {
                Set-MaintenanceBundle $candidate $target $base $next $backup
                Assert-MaintenanceBundleIdentity $node $target $receipt
            } catch {
                if ((Test-Path -LiteralPath $backup) -and (Get-MaintenanceHash $target) -ceq $next) {
                    Assert-MaintenanceIdle $node $target $state
                    Set-MaintenanceBundle $backup $target $next $base ''
                    $restoredAfterProbe = $true
                }
                throw
            }
        }
        $health = 'not_requested'
        if ($StartAfter) {
            $launchLock.ReleaseMutex()
            $launchHeld = $false
            $started = [DateTime]::UtcNow
            StartManaged
            $deadline = $started.AddSeconds(35)
            do {
                if ((ManagerRunning) -and (Test-Path -LiteralPath $statusFile -PathType Leaf) -and
                    (Get-Item -LiteralPath $statusFile).LastWriteTimeUtc -ge $started -and
                    (Get-Content -LiteralPath $statusFile -Raw).Trim() -ceq 'ready') { $health = 'ready'; break }
                Start-Sleep -Milliseconds 500
            } while ([DateTime]::UtcNow -lt $deadline)
            if ($health -cne 'ready') {
                throw 'Connector readiness timed out. Inspect Status or use the pinned rollback once idle.'
            }
        }
        if ($queued) {
            if ($restoring) { Write-MaintenanceOutcome $rollbackPath 'rolled_back' $health }
            else { Write-MaintenanceOutcome $resultPath 'activated' $health }
        }
    } catch {
        if ($queued -and $restored) {
            Write-MaintenanceOutcome $rollbackPath 'rolled_back' 'unconfirmed'
        } elseif ($claimed) {
            if ($restoredAfterProbe) { Write-MaintenanceOutcome $resultPath 'rolled_back' 'not_requested' }
            else { Write-MaintenanceOutcome $resultPath 'review_required' 'unconfirmed' }
        }
        throw
    } finally {
        if ($launchHeld) { $launchLock.ReleaseMutex() }
        if ($held) { $exclusive.ReleaseMutex() }
        $launchLock.Dispose()
        $exclusive.Dispose()
    }
}

switch ($Action) {
    { $_ -in 'PlanCandidate','ActivateCandidate','RollbackCandidate','ApplyMaintenanceRequest','RollbackMaintenanceRequest' } { Invoke-CandidateMaintenance }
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

