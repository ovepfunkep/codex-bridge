#requires -Version 7.4
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Plan','Proof','Native')][string] $Action = 'Plan',
    [Parameter(Mandatory)][string] $Manifest,
    [Parameter(Mandatory)][string] $ManifestSha256,
    [Parameter(Mandatory)][string] $Output,
    [switch] $OwnerApproved
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference = $false
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Windows x64 PowerShell is required.'
}
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$checkedDirectories = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)

function Get-PhysicalItem([string] $Path, [switch] $Directory) {
    if ($Path -notmatch '^[A-Za-z]:\\' -or [IO.Path]::GetFullPath($Path) -cne $Path) {
        throw "Expected a canonical drive-qualified path: $Path"
    }
    if ([IO.DriveInfo]::new($Path.Substring(0,3)).DriveType -ne 'Fixed') { throw 'A local fixed drive is required.' }
    $item = Get-Item -LiteralPath $Path -Force
    if (($item -is [IO.DirectoryInfo]) -ne [bool]$Directory) { throw "Unexpected file type: $Path" }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.LinkType) {
        throw "Linked input is unavailable: $Path"
    }
    for ($cursor = $(if ($Directory) {$item.Parent} else {$item.Directory}); $null -ne $cursor; $cursor = $cursor.Parent) {
        if ($checkedDirectories.Contains($cursor.FullName)) { break }
        if ($cursor.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Linked input ancestor is unavailable: $($cursor.FullName)"
        }
        $null = $checkedDirectories.Add($cursor.FullName)
    }
    return $item
}

function Assert-Pin([string] $Path,[string] $Sha256) {
    $null = Get-PhysicalItem $Path
    if ($Sha256 -cnotmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant() -cne $Sha256) {
        throw "SHA-256 mismatch: $Path"
    }
}

function Assert-OwnerWritableOnly([string] $Path) {
    $currentOwner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($currentOwner,'S-1-5-18','S-1-5-32-544',
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $acl = Get-Acl -LiteralPath $Path
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
        throw "Unexpected owner: $Path"
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and
            !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ([int64]$rule.FileSystemRights -band 0x500d0156L) -and $rule.IdentityReference.Value -notin $trusted) {
            throw "Unexpected mutation rights: $Path"
        }
    }
}

$manifestPath = (Resolve-Path -LiteralPath $Manifest).Path
Assert-Pin $manifestPath $ManifestSha256
$pins = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json -AsHashtable
if ($pins.version -ne 1 -or $pins.revision -cnotmatch '^[a-f0-9]{40,64}$') { throw 'Invalid build manifest.' }
$inputPins = @{}
foreach ($key in $pins.inputs.Keys) {
    if ($inputPins.ContainsKey($key)) { throw "Duplicate Windows input path: $key" }
    $inputPins[$key] = $pins.inputs[$key]
}
$pins.inputs = $inputPins
$proof = 'checks/windows/WindowsJobProof.cs'
$production = @('src/windows/WindowsJobSupervisor.cpp','src/windows/windows-job-host.cc')
$native = $Action -eq 'Native' -or ($Action -eq 'Plan' -and $pins.sources.Count -eq 3)
$sources = @($proof)
if ($native) { $sources += $production }
if ($pins.sources.Count -ne $sources.Count -or @($sources | Where-Object { !$pins.sources.Contains($_) }).Count) {
    throw 'The source set must match the selected recipe exactly.'
}
foreach ($source in $sources) { Assert-Pin (Join-Path $repo $source.Replace('/','\')) $pins.sources[$source] }
$tools = @('csc')
if ($native) { $tools += 'cl','link','dumpbin','node' }
foreach ($tool in $tools) {
    $path = $pins.tools[$tool]
    if ($null -eq $path -or !$pins.inputs.Contains($path) -or [IO.Path]::GetFileName($path) -ine "$tool.exe") {
        throw "No exact pin for $tool.exe"
    }
}
foreach ($path in $pins.inputs.Keys) { Assert-Pin $path $pins.inputs[$path] }
$references = foreach ($name in 'mscorlib.dll','System.dll') {
    $assembly = Join-Path (Split-Path -Parent $pins.tools.csc) $name
    if (!$pins.inputs.Contains($assembly)) { throw "Pin the single-link Framework copy of $name." }
    "/reference:$assembly"
}
$outputPath = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $outputPath) { throw 'Supply a new output directory.' }
$null = Get-PhysicalItem (Split-Path -Parent $outputPath) -Directory
Assert-OwnerWritableOnly (Split-Path -Parent $outputPath)
$localTemp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
if (!$outputPath.StartsWith($localTemp,[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use an owner-private directory under the current TEMP.'
}

if ($native) {
    if ($pins.msvcVersion -cnotmatch '^14\.[34][0-9]\.\d+$' -or $pins.sdkVersion -ne '10.0.26100.0' -or
        $pins.nodeVersion -cnotmatch '^\d+\.\d+\.\d+$' -or $pins.nodeAbi -cnotmatch '^\d+$' -or
        !$pins.inputs.Contains($pins.nodeVersionHeader) -or !$pins.inputs.Contains($pins.nodeLib)) {
        throw 'Pin v143, SDK 10.0.26100.0 and the exact x64 Node release, headers and import library.'
    }
    foreach ($directory in @($pins.include) + @($pins.library)) {
        $null = Get-PhysicalItem $directory -Directory
        Assert-OwnerWritableOnly $directory
        foreach ($entry in Get-ChildItem -LiteralPath $directory -Recurse -File -Force) {
            if (!$pins.inputs.Contains($entry.FullName)) { throw "Unpinned input: $($entry.FullName)" }
        }
    }
    foreach ($source in $sources) { Assert-OwnerWritableOnly (Join-Path $repo $source.Replace('/','\')) }
    foreach ($tool in $tools) { Assert-OwnerWritableOnly (Split-Path -Parent $pins.tools[$tool]) }
    $header = Get-Content -Raw -LiteralPath $pins.nodeVersionHeader
    if ($header -notmatch "(?m)^#define\s+NODE_MODULE_VERSION\s+$($pins.nodeAbi)\s*$") {
        throw 'Node header ABI differs from the manifest.'
    }
}

$outputs = @('WindowsJobProof.exe')
if ($native) { $outputs += 'WindowsJobSupervisor.exe','windows-job-host.node' }
[pscustomobject]@{ action=$Action; active=$false; sources=$sources; outputs=$outputs; directory=$outputPath } |
    ConvertTo-Json -Compress | Write-Output
if ($Action -eq 'Plan' -or $WhatIfPreference) { return }
if (!$OwnerApproved) { throw 'Build requires an explicit owner-approved manifest.' }
if (!$PSCmdlet.ShouldProcess($outputPath,'Build the pinned Windows Job binaries offline')) { return }

function Invoke-Pinned([string] $Tool,[string[]] $Argv) {
    $exe = $pins.tools[$Tool]
    $checkedDirectories.Clear()
    Assert-Pin $exe $pins.inputs[$exe]
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $outputPath
    $start.Environment.Clear()
    $start.Environment['SystemRoot'] = [Environment]::GetFolderPath('Windows')
    $start.Environment['TEMP'] = $outputPath
    $start.Environment['TMP'] = $outputPath
    $start.Environment['Path'] = Split-Path -Parent $exe
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($arg in $Argv) { $start.ArgumentList.Add($arg) }
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(120000)) { $process.Kill($true); throw "$Tool exceeded its build timeout." }
        if ($process.ExitCode) { throw "$Tool failed. $($stdout.Result) $($stderr.Result)" }
        return $stdout.Result
    } finally { $process.Dispose() }
}

function Assert-Pe([string] $Path,[bool] $Dll) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -lt 256 -or [BitConverter]::ToUInt16($bytes,0) -ne 0x5A4D) { throw "Invalid PE: $Path" }
    $offset = [BitConverter]::ToInt32($bytes,0x3c)
    if ($offset -lt 64 -or $offset -gt $bytes.Length - 26 -or
        [BitConverter]::ToUInt32($bytes,$offset) -ne 0x4550 -or
        [BitConverter]::ToUInt16($bytes,$offset + 4) -ne 0x8664 -or
        [BitConverter]::ToUInt16($bytes,$offset + 24) -ne 0x20b -or
        [bool]([BitConverter]::ToUInt16($bytes,$offset + 22) -band 0x2000) -ne $Dll) {
        throw "Unexpected PE architecture or image type: $Path"
    }
}

[IO.Directory]::CreateDirectory($outputPath) | Out-Null
$proofOut = Join-Path $outputPath 'WindowsJobProof.exe'
$null = Invoke-Pinned csc (@('/nologo','/noconfig','/nostdlib+','/warnaserror+','/target:exe','/platform:x64',"/out:$proofOut") +
    $references + @((Join-Path $repo $proof)))
Assert-Pe $proofOut $false
if ($native) {
    $runtime = (Invoke-Pinned node @('-p','JSON.stringify([process.platform,process.arch,process.version,process.versions.modules])')).Trim() |
        ConvertFrom-Json -NoEnumerate
    if ((-join $runtime) -cne "win32x64v$($pins.nodeVersion)$($pins.nodeAbi)") { throw 'Node runtime pin mismatch.' }
    $buildArgs = @('/nologo','/c','/std:c++17','/EHsc','/W4','/WX','/O2','/MT','/D_WIN32_WINNT=0x0A00')
    $includes = @($pins.include | ForEach-Object { "/I$_" })
    $libraries = @($pins.library | ForEach-Object { "/LIBPATH:$_" })
    $common = @('/NOLOGO','/MACHINE:X64','/INCREMENTAL:NO','/WX')
    $images = @(
        @{ source=$production[0]; output=$outputs[1]; dll=$false; extra=@('/SUBSYSTEM:CONSOLE','kernel32.lib','advapi32.lib','bcrypt.lib') },
        @{ source=$production[1]; output=$outputs[2]; dll=$true; extra=@('/DLL','kernel32.lib','advapi32.lib','bcrypt.lib',$pins.nodeLib) }
    )
    foreach ($image in $images) {
        $source = Join-Path $repo $image.source
        Assert-Pin $source $pins.sources[$image.source]
        $object = Join-Path $outputPath ($image.output + '.obj')
        $target = Join-Path $outputPath $image.output
        $null = Invoke-Pinned cl ($buildArgs + $includes + @("/Fo$object",$source))
        $null = Invoke-Pinned link ($common + $libraries + @("/OUT:$target",$object) + $image.extra)
        Assert-Pe $target $image.dll
        $imports = Invoke-Pinned dumpbin @('/DEPENDENTS',$target)
        $observed = [regex]::Matches($imports,'(?im)^\s+([a-z0-9_.-]+\.(?:dll|exe))\s*$')
        $allowed = @('kernel32.dll','advapi32.dll','bcrypt.dll','ntdll.dll')
        if ($image.dll) { $allowed += 'node.exe' }
        if (!$observed.Count -or @($observed | Where-Object { $_.Groups[1].Value -notin $allowed }).Count) {
            throw "Unexpected loader dependencies: $($image.output)"
        }
        if ($image.dll -and (Invoke-Pinned dumpbin @('/EXPORTS',$target)) -notmatch '\bnapi_register_module_v1\b') {
            throw 'The addon does not export its Node-API entry point.'
        }
    }
}
$sums = foreach ($file in $outputs) {
    $digest = (Get-FileHash -LiteralPath (Join-Path $outputPath $file)).Hash.ToLowerInvariant()
    "$digest  $file"
}
$sums | Set-Content -LiteralPath (Join-Path $outputPath 'SHA256SUMS') -Encoding utf8NoBOM
