#requires -Version 7.4
[CmdletBinding()]
param([Parameter(Mandatory)][string] $Scratch)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$scratchPath = [IO.Path]::GetFullPath($Scratch)
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
if (!$scratchPath.StartsWith($temp,[StringComparison]::OrdinalIgnoreCase) -or (Test-Path -LiteralPath $scratchPath)) {
    throw 'Choose a new directory under the current TEMP.'
}
$vs = 'C:\Program Files\Microsoft Visual Studio\18\Community'
$msvcParent = Join-Path $vs 'VC\Tools\MSVC'
$msvc = Get-ChildItem -LiteralPath $msvcParent -Directory | Where-Object Name -Match '^14\.44\.\d+$' |
    Sort-Object {[version]$_.Name} -Descending | Select-Object -First 1
if (!$msvc) { throw 'MSVC v143 14.44 x64 is unavailable.' }
$bin = Join-Path $msvc.FullName 'bin\Hostx64\x64'
$sdk = 'C:\Program Files (x86)\Windows Kits\10'
$sdkVersion = '10.0.26100.0'
$sdkInclude = Join-Path $sdk "Include\$sdkVersion"
$sdkLib = Join-Path $sdk "Lib\$sdkVersion"
$nodeSdk = Join-Path $repo 'node-sdk-26.14.0'
$nodeHeaders = Join-Path $nodeSdk 'node-v26.14.0\include\node'
$node = 'C:\Program Files\nodejs\node.exe'
$nodeLib = Join-Path $nodeSdk 'node.lib'
$nodeArchive = Join-Path $nodeSdk 'node-v26.14.0-headers.tar.gz'
function Sha([string] $Path) { (Get-FileHash -LiteralPath $Path).Hash.ToLowerInvariant() }
if ((Sha $node) -cne '14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623' -or
    (Sha $nodeLib) -cne 'caad0090dc3add94c06abd01e395e8ec0f1586c10071bda1f99480445d695f6f' -or
    (Sha $nodeArchive) -cne '4178c388b5f090b25a5006ac6ed2896924711df7781c10ef853479549d654a48') {
    throw 'Node.js release inputs must match the published hashes.'
}
$include = @((Join-Path $msvc.FullName 'include'),(Join-Path $sdkInclude 'ucrt'),
    (Join-Path $sdkInclude 'shared'),(Join-Path $sdkInclude 'um'),$nodeHeaders)
$library = @((Join-Path $msvc.FullName 'lib\x64'),(Join-Path $sdkLib 'ucrt\x64'),(Join-Path $sdkLib 'um\x64'))
foreach ($dir in $include + $library + @($bin)) {
    if (!(Test-Path -LiteralPath $dir -PathType Container)) { throw "Required directory missing: $dir" }
}
[IO.Directory]::CreateDirectory($scratchPath) | Out-Null
$acl = Get-Acl -LiteralPath $scratchPath
$acl.SetAccessRuleProtection($true,$false)
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
foreach ($sid in @($owner,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
                       [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl',
        'ContainerInherit,ObjectInherit','None','Allow'))
}
Set-Acl -LiteralPath $scratchPath -AclObject $acl
$framework = Join-Path $scratchPath 'framework'
$frameworkSource = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
$inputs = [ordered]@{}
foreach ($relative in 'csc.exe','csc.exe.config','System.dll','mscorlib.dll','1033\cscui.dll','1049\cscui.dll') {
    $source = Join-Path $frameworkSource $relative
    if (!(Test-Path -LiteralPath $source)) { continue }
    $dest = Join-Path $framework $relative
    [IO.Directory]::CreateDirectory((Split-Path -Parent $dest)) | Out-Null
    [IO.File]::Copy($source,$dest,$false)
    $inputs[$dest] = Sha $source
}
foreach ($dir in $include + $library + @($bin)) {
    foreach ($file in Get-ChildItem -LiteralPath $dir -Recurse -File -Force | Sort-Object FullName) {
        $inputs[$file.FullName] = Sha $file.FullName
    }
}
$inputs[$node] = Sha $node
$inputs[$nodeLib] = Sha $nodeLib
$sources = [ordered]@{}
foreach ($path in 'checks/windows/WindowsJobProof.cs','src/windows/WindowsJobSupervisor.cpp','src/windows/windows-job-host.cc') {
    $sources[$path] = Sha (Join-Path $repo $path)
}
$revision = (Get-FileHash -LiteralPath (Join-Path $repo 'windows-job-SHA256SUMS.txt')).Hash.ToLowerInvariant()
$manifest = Join-Path $scratchPath 'native-build.json'
[ordered]@{
    version=1; revision=$revision; sources=$sources; inputs=$inputs
    tools=[ordered]@{csc=(Join-Path $framework 'csc.exe'); cl=(Join-Path $bin 'cl.exe')
        link=(Join-Path $bin 'link.exe'); dumpbin=(Join-Path $bin 'dumpbin.exe'); node=$node}
    include=$include; library=$library; msvcVersion=$msvc.Name; sdkVersion=$sdkVersion
    nodeVersion='26.14.0'; nodeAbi='147'; nodeVersionHeader=(Join-Path $nodeHeaders 'node_version.h'); nodeLib=$nodeLib
} | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
[ordered]@{ manifest=$manifest; sha256=(Sha $manifest); output=(Join-Path $scratchPath 'out') } | ConvertTo-Json -Compress
