[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Start','Stop','Restart','Status','Doctor','InstallStartup','UninstallStartup','ForgetKey','Run')]
    [string]$Action = 'Status'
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
    throw 'Stop requested. The manager is waiting for active Bridge tasks or a readiness probe to finish.'
}

switch ($Action) {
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
