[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'Start-CodexMonitor.ps1'
$monitor = Join-Path $PSScriptRoot 'CodexMonitor.mjs'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$desktop = [Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)

foreach ($file in @($launcher, $monitor, $powershell)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file is missing at $file." }
}
if (-not $desktop -or -not (Test-Path -LiteralPath $desktop -PathType Container)) {
    throw 'Windows could not locate your Desktop folder. Run this script as the Windows user who owns the shortcut and check that their Desktop is available.'
}

$shortcutPath = Join-Path $desktop 'Codex Monitor.lnk'
if (Test-Path -LiteralPath $shortcutPath -PathType Container) {
    throw "A directory occupies $shortcutPath. Move it before repairing the shortcut."
}

# Build a fresh link so repairing a broken link also replaces any stale properties.
$stagedPath = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.lnk')
$arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -FromShortcut' -f $launcher
try {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($stagedPath)
    $shortcut.TargetPath = $powershell
    $shortcut.Arguments = $arguments
    $shortcut.WorkingDirectory = $PSScriptRoot
    $shortcut.Description = 'Open the local Codex Monitor'
    $shortcut.Save()
    $saved = $shell.CreateShortcut($stagedPath)
    if ($saved.TargetPath -ne $powershell -or $saved.Arguments -cne $arguments -or $saved.WorkingDirectory -ne $PSScriptRoot) {
        throw 'Windows could not preserve the shortcut paths. Run the installer from a local folder with an ASCII path.'
    }
    Copy-Item -LiteralPath $stagedPath -Destination $shortcutPath -Force
    Write-Host "Codex Monitor shortcut installed at $shortcutPath"
} finally {
    if (Test-Path -LiteralPath $stagedPath) { Remove-Item -LiteralPath $stagedPath }
}
