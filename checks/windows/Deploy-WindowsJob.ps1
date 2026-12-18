#requires -Version 7.4
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High')]
param(
    [ValidateSet('Plan','Install','Rollback')][string] $Action = 'Plan',
    [Parameter(Mandatory)][string] $Manifest,
    [Parameter(Mandatory)][string] $ManifestSha256,
    [Parameter(Mandatory)][string] $ReleaseRoot,
    [Parameter(Mandatory)][string] $InstalledPlugin,
    [Parameter(Mandatory)][string] $ProjectConfig,
    [Parameter(Mandatory)][string] $JournalDirectory,
    [string] $TestRoot,
    [switch] $OwnerApproved
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Windows x64 PowerShell is required.'
}

function Physical([string] $Path,[bool] $Directory) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($Path) -cne $Path -or
        [IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -ne 'Fixed') {
        throw "Expected a canonical path on a fixed drive: $Path"
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item -is [IO.DirectoryInfo]) -ne $Directory) { throw "Unexpected file type: $Path" }
    for ($cursor = $item; $null -ne $cursor; $cursor = $(if ($cursor -is [IO.DirectoryInfo]) {$cursor.Parent} else {$cursor.Directory})) {
        $physical = Get-Item -LiteralPath $cursor.FullName -Force
        if ($physical.Attributes -band [IO.FileAttributes]::ReparsePoint -or $physical.LinkType) {
            throw "Linked deployment path: $($physical.FullName)"
        }
    }
}

function Hash([string] $Path) {
    Physical $Path $false
    (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Match([string] $Path,[string] $Expected) {
    if ($Expected -cnotmatch '^[a-f0-9]{64}$' -or (Hash $Path) -cne $Expected) { throw "Digest mismatch: $Path" }
}

function Current([string] $Path) {
    if (!(Test-Path -LiteralPath $Path)) { return $null }
    Hash $Path
}

function Match-State([string] $Path,[AllowNull()][object] $Expected) {
    if ($null -eq $Expected) {
        if (Test-Path -LiteralPath $Path) { throw "Expected an absent target: $Path" }
    } else { Match $Path $Expected }
}
function Assert-Protected([string] $Path,[bool] $CanOwnerWrite,[switch] $Private) {
    $acl = Get-Acl -LiteralPath $Path
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $trusted = @('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($CanOwnerWrite) { $trusted += $identity.User.Value }
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
        throw "Unexpected owner: $Path"
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow' -or ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
        $mask = [int64]$rule.FileSystemRights
        if (($Private -or ($mask -band 0x500d0156L)) -and $rule.IdentityReference.Value -notin $trusted) {
            throw "Untrusted access rights: $Path"
        }
    }
}

function Assert-Idle {
    $bundle = Join-Path $InstalledPlugin 'dist\index.mjs'
    $bridge = Get-CimInstance -ClassName Win32_Process |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and
            $_.CommandLine.Replace('/','\').IndexOf($bundle,[StringComparison]::OrdinalIgnoreCase) -ge 0 -and
            $_.Name -match '^(node|codex|codex-bridge)(\.exe)?$' }
    if ($bridge) { throw 'The target Bridge is running. This tool never stops or starts it.' }
}

function Replace-Verified([string] $Source,[string] $Target,[AllowNull()][object] $From,[string] $To) {
    Match $Source $To
    Match-State $Target $From
    $sameVolume = Join-Path (Split-Path -Parent $Target) ('.bridge-job-stage-' + [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::Copy($Source,$sameVolume,$false)
        Match $sameVolume $To
        Match-State $Target $From
        if ($null -eq $From) { [IO.File]::Move($sameVolume,$Target,$false) }
        else { [IO.File]::Replace($sameVolume,$Target,[NullString]::Value) }
        Match $Target $To
    } finally {
        if (Test-Path -LiteralPath $sameVolume) { Remove-Item -LiteralPath $sameVolume }
    }
}

if ($Action -ne 'Rollback') { Physical $ReleaseRoot $true }
Physical $InstalledPlugin $true
Physical $JournalDirectory $true
Physical $ProjectConfig $false
Assert-Protected $JournalDirectory $true -Private
if ($TestRoot) {
    Physical $TestRoot $true
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
    if (!$TestRoot.StartsWith($temp,[StringComparison]::OrdinalIgnoreCase) -or
        [IO.Path]::GetFileName($TestRoot) -notmatch '^bridge-deploy-fixture-[0-9a-f]{12}$') {
        throw 'Test transactions require a fresh named fixture under TEMP.'
    }
    Assert-Protected $TestRoot $true -Private
    foreach ($path in @($ReleaseRoot,$InstalledPlugin,$ProjectConfig,$JournalDirectory,(Resolve-Path -LiteralPath $Manifest).Path)) {
        if (!$path.StartsWith($TestRoot+'\',[StringComparison]::OrdinalIgnoreCase)) {
            throw 'Test transaction path escaped its fixture.'
        }
    }
} else {
    if ($ReleaseRoot -notmatch '^[A-Za-z]:\\Program Files\\Codex Bridge\\[^\\]+(?:\\[^\\]+)*$') {
        throw 'Stage releases in a versioned protected Codex Bridge directory.'
    }
    if ($Action -ne 'Rollback') {
        for ($ancestor = Get-Item -LiteralPath $ReleaseRoot; $ancestor.Parent; $ancestor = $ancestor.Parent) {
            Assert-Protected $ancestor.FullName $false
        }
    }
}
$manifestPath = (Resolve-Path -LiteralPath $Manifest).Path
Match $manifestPath $ManifestSha256
$release = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json -AsHashtable
if ($release.version -ne 1 -or $release.releaseId -cnotmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$') {
    throw 'Invalid release manifest.'
}
$items = [ordered]@{
    'index.mjs' = Join-Path $InstalledPlugin 'dist\index.mjs'
    'windows-job-host.node' = Join-Path $InstalledPlugin 'dist\windows-job-host.node'
    'plugin.json' = Join-Path $InstalledPlugin 'plugin.json'
    'projects.json' = $ProjectConfig
}
$approvedFiles = @($items.Keys) + @('WindowsJobSupervisor.exe')
if ($release.new.Count -ne $approvedFiles.Count -or $release.before.Count -ne $items.Count) { throw 'Incomplete release pins.' }
$stagedConfig = Join-Path $JournalDirectory ($release.releaseId + '.projects.next.json')
function Staged([string] $File) {
    if ($File -eq 'projects.json') { return $stagedConfig }
    return Join-Path $ReleaseRoot $File
}
foreach($file in $approvedFiles){
    if (!$release.new.Contains($file) -or $release.new[$file] -cnotmatch '^[a-f0-9]{64}$') { throw "Missing release digest: $file" }
}
foreach($file in $items.Keys){
    if (!$release.before.Contains($file) -or ($null -eq $release.before[$file] -and $file -ne 'windows-job-host.node') -or
        ($null -ne $release.before[$file] -and $release.before[$file] -cnotmatch '^[a-f0-9]{64}$')) { throw "Missing base digest: $file" }
}
if ($Action -ne 'Rollback') {
    $receipt = Join-Path $ReleaseRoot 'acceptance.json'
    Match $receipt $release.acceptanceSha256
    $accepted = Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json -AsHashtable
    if ([bool]$TestRoot -ne ($accepted.Contains('fixture') -and $accepted.fixture -eq $true)) {
        throw 'Production and fixture acceptance receipts cannot be interchanged.'
    }
    foreach ($gate in 'registeredMxc','nestedCodexMxc','cli','appServer','treeShutdown','handleIsolation','nativeTransport',
                       'packageAndAbi','cliFixtureFullSuite','installerRollback') {
        if (!$accepted.Contains($gate) -or $accepted[$gate] -isnot [bool] -or !$accepted[$gate]) {
            throw "Release gate is not accepted: $gate"
        }
    }
    if ($accepted.releaseId -cne $release.releaseId) { throw 'Acceptance report identifies another release.' }
    foreach ($file in $approvedFiles) {
        $source = Staged $file
        Match $source $release.new[$file]
        if ($file -eq 'projects.json') { Assert-Protected $source $true -Private }
        else { Assert-Protected $source ([bool]$TestRoot) }
        if ($accepted.files[$file] -cne $release.new[$file]) { throw "Acceptance pins do not match $file" }
    }
    $newConfig = Get-Content -Raw -LiteralPath $stagedConfig | ConvertFrom-Json -AsHashtable
    $supervisor = Join-Path $ReleaseRoot 'WindowsJobSupervisor.exe'
    if ($newConfig.windowsJobSupervisor.executable -cne $supervisor -or
        $newConfig.windowsJobSupervisor.checksum -cne $release.new['WindowsJobSupervisor.exe']) {
        throw 'The staged configuration does not bind the exact helper.'
    }
}
$backup = Join-Path $JournalDirectory $release.releaseId
$recordPath = Join-Path $backup 'transaction.json'
function Compare-UserConfig($Previous,$Next) {
    ($Previous | ConvertTo-Json -Depth 100 -Compress) -ceq ($Next | ConvertTo-Json -Depth 100 -Compress)
}

function Restore-Transaction {
    Assert-Idle
    Physical $backup $true
    Assert-Protected $backup $true -Private
    Physical $recordPath $false
    $record = Get-Content -Raw -LiteralPath $recordPath | ConvertFrom-Json -AsHashtable
    if ($record.version -ne 1 -or $record.manifest -cne $ManifestSha256 -or $record.fixture -ne [bool]$TestRoot) {
        throw 'Backup transaction mismatch.'
    }
    foreach ($file in $items.Keys) {
        if ($record.targets[$file] -cne $items[$file]) { throw 'Backup target mismatch.' }
        Match-State (Join-Path $backup $file) $release.before[$file]
        $actual = Current $items[$file]
        if ($actual -cne $release.before[$file] -and $actual -cne $release.new[$file]) {
            throw "Rollback refuses unexpected target bytes: $file"
        }
    }
    foreach ($file in @('projects.json','plugin.json','index.mjs','windows-job-host.node')) {
        Assert-Idle
        $target = $items[$file]
        if ((Current $target) -ceq $release.new[$file]) {
            if ($null -eq $release.before[$file]) {
                Match $target $release.new[$file]
                Remove-Item -LiteralPath $target
            } else { Replace-Verified (Join-Path $backup $file) $target $release.new[$file] $release.before[$file] }
        }
        if ($null -eq $release.before[$file]) { Match-State $target $null; continue }
        $acl = Get-Acl -LiteralPath $target
        if ($acl.Sddl -cne $record.acls[$file]) {
            $acl.SetSecurityDescriptorSddlForm($record.acls[$file])
            Set-Acl -LiteralPath $target -AclObject $acl
        }
        Match $target $release.before[$file]
        if ((Get-Acl -LiteralPath $target).Sddl -cne $record.acls[$file]) { throw 'Rollback ACL verification failed.' }
    }
}
[pscustomobject]@{action=$Action; release=$release.releaseId; active=$false; backup=$backup} | ConvertTo-Json -Compress
if ($Action -eq 'Plan' -or $WhatIfPreference) { return }
if (!$OwnerApproved) { throw 'An explicit installation or rollback approval is required.' }
if (!$PSCmdlet.ShouldProcess($InstalledPlugin,$Action)) { return }
Assert-Idle
$lock = [IO.File]::Open((Join-Path $JournalDirectory 'deployment.lock'),[IO.FileMode]::OpenOrCreate,
    [IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try {
    Assert-Idle
    if ($Action -eq 'Install') {
        if (Test-Path -LiteralPath $backup) { throw 'An existing transaction requires rollback or review.' }
        foreach ($file in $items.Keys) { Match-State $items[$file] $release.before[$file] }
        $oldConfig = Get-Content -Raw -LiteralPath $ProjectConfig | ConvertFrom-Json -AsHashtable
        $null = $oldConfig.Remove('windowsJobSupervisor')
        $null = $newConfig.Remove('windowsJobSupervisor')
        if ((Compare-UserConfig $oldConfig $newConfig) -eq $false) {
            throw 'The new configuration changes unrelated owner settings.'
        }
        [IO.Directory]::CreateDirectory($backup) | Out-Null
        Assert-Protected $backup $true -Private
        $acls = [ordered]@{}
        foreach ($file in $items.Keys) {
            if ($null -eq $release.before[$file]) {
                if ($file -ne 'windows-job-host.node') { throw 'Only the addon may be absent from an existing install.' }
                $acls[$file] = $null
                continue
            }
            $saved = Join-Path $backup $file
            [IO.File]::Copy($items[$file],$saved,$false)
            Match $saved $release.before[$file]
            $acls[$file] = (Get-Acl -LiteralPath $items[$file]).Sddl
        }
        @{ version=1; manifest=$ManifestSha256; fixture=[bool]$TestRoot; targets=$items; acls=$acls } |
            ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $recordPath -Encoding utf8NoBOM
        try {
            foreach ($file in $items.Keys) {
                Assert-Idle
                Replace-Verified (Staged $file) $items[$file] $release.before[$file] $release.new[$file]
                if ($null -ne $acls[$file] -and (Get-Acl -LiteralPath $items[$file]).Sddl -cne $acls[$file]) {
                    throw 'Deployment changed the target ACL.'
                }
            }
        } catch {
            Restore-Transaction
            throw
        }
    } else {
        Restore-Transaction
    }
} finally { $lock.Dispose() }
