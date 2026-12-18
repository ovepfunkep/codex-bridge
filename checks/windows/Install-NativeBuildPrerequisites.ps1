#requires -Version 7.4
[CmdletBinding(SupportsShouldProcess, ConfirmImpact='High')]
param([switch] $Install, [switch] $OwnerApproved)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Windows x64 PowerShell is required.'
}
$installerDir = Join-Path "${env:ProgramFiles(x86)}" 'Microsoft Visual Studio\Installer'
$setup = Join-Path $installerDir 'setup.exe'
$vswhere = Join-Path $installerDir 'vswhere.exe'
foreach ($file in $setup,$vswhere) {
    $sig = Get-AuthenticodeSignature -LiteralPath $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(?:^|, )O=Microsoft Corporation(?:,|$)') {
        throw "Expected a verified Microsoft signature for $file"
    }
}
$instances = @(& $vswhere -all -products Microsoft.VisualStudio.Product.Community -format json | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0 -or $instances.Count -ne 1 -or $instances[0].channelId -ne 'VisualStudio.18.Release') {
    throw 'Expected exactly one Visual Studio Community 18 release installation.'
}
$instance = $instances[0]
$components = @('Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64','Microsoft.VisualStudio.Component.Windows11SDK.26100')
function Missing {
    foreach ($component in $components) {
        $paths = @(& $vswhere -products Microsoft.VisualStudio.Product.Community -requires $component -property installationPath)
        if ($LASTEXITCODE -ne 0) { throw 'vswhere failed.' }
        if ($instance.installationPath -notin $paths) { $component }
    }
}
$needed = @(Missing)
[ordered]@{
    visualStudio = $instance.installationPath
    version = $instance.installationVersion
    missing = $needed
    restartRequested = $false
} | ConvertTo-Json -Compress | Write-Output
if (!$Install -or !$needed.Count) { return }
if (!$OwnerApproved) { throw 'The listed system components require explicit owner approval.' }
if (!$PSCmdlet.ShouldProcess($instance.installationPath,'Add Microsoft C++ tools and Windows SDK without restarting')) { return }
if (Get-Process devenv,vs_installer -ErrorAction SilentlyContinue) {
    throw 'Close Visual Studio and its installer before adding components.'
}
$startArgs = @('modify','--installPath',('"' + $instance.installationPath + '"'),'--passive','--norestart')
foreach ($component in $needed) { $startArgs += '--add',$component }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$start = @{FilePath=$setup; ArgumentList=$startArgs; WorkingDirectory=$PSScriptRoot; Wait=$true; PassThru=$true}
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $start.Verb = 'RunAs' }
$process = Start-Process @start
if ($process.ExitCode -notin 0,3010) { throw "Visual Studio Installer exited with code $($process.ExitCode)." }
$remaining = @(Missing)
if ($remaining.Count) { throw ('Components still missing: ' + ($remaining -join ', ')) }
[ordered]@{ installed=$needed; restartRequired=($process.ExitCode -eq 3010) } | ConvertTo-Json -Compress
