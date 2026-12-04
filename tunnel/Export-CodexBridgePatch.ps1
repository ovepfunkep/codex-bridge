[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [guid]$TaskId,
    [Parameter(Mandatory)]
    [string]$Destination,
    [string]$StateDirectory
)

$ErrorActionPreference = 'Stop'
$bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/codex-bridge/dist/index.mjs'
$installedConfig = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
$bridge = (Get-Content -LiteralPath $installedConfig -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
$node = Join-Path (($bridge.env.PATH -split ';')[0]) 'node.exe'
$savedState = $env:CODEX_BRIDGE_STATE
try {
    if ($StateDirectory) { $env:CODEX_BRIDGE_STATE = $StateDirectory }
    & $node $bundle export-patch $TaskId.ToString() $Destination
    if ($LASTEXITCODE -ne 0) { throw 'Codex Bridge did not export a patch.' }
} finally {
    [Environment]::SetEnvironmentVariable('CODEX_BRIDGE_STATE', $savedState, 'Process')
}
