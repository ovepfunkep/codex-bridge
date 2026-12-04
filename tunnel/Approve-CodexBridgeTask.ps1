[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [guid]$TaskId,
    [string]$ProjectConfig,
    [string]$StateDirectory
)

$ErrorActionPreference = 'Stop'
$bundle = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/codex-bridge/dist/index.mjs'
$installedConfig = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
$bridge = (Get-Content -LiteralPath $installedConfig -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
$node = Join-Path (($bridge.env.PATH -split ';')[0]) 'node.exe'
$savedConfig = $env:CODEX_BRIDGE_CONFIG
$savedState = $env:CODEX_BRIDGE_STATE
try {
    if ($ProjectConfig) { $env:CODEX_BRIDGE_CONFIG = $ProjectConfig }
    if ($StateDirectory) { $env:CODEX_BRIDGE_STATE = $StateDirectory }
    & $node $bundle approve $TaskId.ToString()
    if ($LASTEXITCODE -ne 0) { throw 'Codex Bridge did not record an approval.' }
} finally {
    [Environment]::SetEnvironmentVariable('CODEX_BRIDGE_CONFIG', $savedConfig, 'Process')
    [Environment]::SetEnvironmentVariable('CODEX_BRIDGE_STATE', $savedState, 'Process')
}
