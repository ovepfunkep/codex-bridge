[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('sonya','ivan')][string]$ProfileId,
    [Parameter(Mandatory)][ValidateSet('Status','Login','Enable','Disable','SetDefault','SetAccess','Bind')][string]$Action,
    [string[]]$ReadProjects, [string[]]$EditProjects,
    [ValidatePattern("^acct_[a-f0-9]{32}$")][string]$ExpectedFingerprint
)

$ErrorActionPreference = 'Stop'
$root = if ($env:CODEX_BRIDGE_STATE) { $env:CODEX_BRIDGE_STATE } else { Join-Path $env:USERPROFILE '.codex-bridge' }
$policy = if ($env:CODEX_BRIDGE_CONFIG) { $env:CODEX_BRIDGE_CONFIG } else { Join-Path $root 'projects.json' }
$profileDirectory = if ($ProfileId -eq 'ivan') { Join-Path $root 'codex-profiles/ivan' } elseif ($env:CODEX_BRIDGE_SONYA_HOME) {
    $env:CODEX_BRIDGE_SONYA_HOME
} else { Join-Path $root 'codex-profiles/sonya' }
$installed = Join-Path $env:USERPROFILE '.codex/plugins/codex-bridge/mcp.json'
$server = (Get-Content -LiteralPath $installed -Raw | ConvertFrom-Json).mcpServers.'codex-bridge'
$runtime = $server.env
$cli = if ($env:CODEX_BRIDGE_CLI) { $env:CODEX_BRIDGE_CLI } else { $runtime.CODEX_BRIDGE_CLI }
if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Installed Codex CLI was not found.' }

function Invoke-ProfileCodex([string[]]$arguments, [switch]$capture) {
    $start = [Diagnostics.ProcessStartInfo]::new($cli)
    $start.UseShellExecute = $false
    $start.Environment['CODEX_HOME'] = $profileDirectory
    foreach ($name in @('OPENAI_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN','CODEX_BRIDGE_TUNNEL_RUNTIME_KEY')) {
        [void]$start.Environment.Remove($name)
    }
    $start.ArgumentList.Add('-c')
    $start.ArgumentList.Add('cli_auth_credentials_store="file"')
    foreach ($argument in $arguments) { $start.ArgumentList.Add($argument) }
    if ($capture) {
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
    }
    $process = [Diagnostics.Process]::Start($start)
    try {
        if ($capture) {
            $stdout = $process.StandardOutput.ReadToEndAsync()
            $stderr = $process.StandardError.ReadToEndAsync()
        }
        $process.WaitForExit()
        if ($capture) {
            $message = [string]$stdout.GetAwaiter().GetResult() + [string]$stderr.GetAwaiter().GetResult()
            return ($process.ExitCode -eq 0 -and $message -match 'logged in using ChatGPT')
        }
        if ($process.ExitCode -ne 0) { throw "Codex login failed with exit code $($process.ExitCode)." }
    } finally { $process.Dispose() }
}

if ($Action -in @('Login','Bind','Status')) {
    if ($Action -eq 'Login') { [void][IO.Directory]::CreateDirectory($profileDirectory) }
    foreach ($path in @((Split-Path -Parent $profileDirectory), $profileDirectory, (Join-Path $profileDirectory 'auth.json'))) {
        if ((Test-Path -LiteralPath $path) -and ((Get-Item -Force -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The separate profile directory or credentials cannot be linked.'
        }
    }
}
function Get-ProfileIdentity {
    $bundle = Join-Path (Split-Path -Parent $installed) 'dist/index.mjs'
    $previousCli = $env:CODEX_BRIDGE_CLI
    try {
        $env:CODEX_BRIDGE_CLI = $cli
        $identity = & $server.command $bundle 'inspect-profile-account' $ProfileId | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0) { throw 'Codex account identity lookup failed.' }
        return $identity
    } finally { $env:CODEX_BRIDGE_CLI = $previousCli }
}
if ($Action -eq 'Status') {
    Get-ProfileIdentity
    return
}
if ($Action -eq 'Login') {
    if (Invoke-ProfileCodex @('login','status') -capture) { throw 'This profile already has a ChatGPT login.' }
    if (Test-Path -LiteralPath (Join-Path $profileDirectory 'auth.json')) { throw 'An existing credential file requires a deliberate local renewal with no Bridge tasks running.' }
    Invoke-ProfileCodex @('login','--device-auth')
    if (-not (Invoke-ProfileCodex @('login','status') -capture)) { throw 'ChatGPT login could not be verified.' }
    Write-Host 'Login verified. Use Status, then Bind with the fingerprint of the intended account.'
    return
}
$original=[IO.File]::ReadAllText($policy)
$config=$original | ConvertFrom-Json -AsHashtable
if (-not $config.codexProfiles -or -not $config.codexProfiles[$ProfileId]) { throw 'Profile policy is missing. Install Bridge 1.2 first.' }
$profile=$config.codexProfiles[$ProfileId]
if ($Action -eq 'Enable') {
    if (-not (Invoke-ProfileCodex @('login','status') -capture)) { throw 'Complete a local ChatGPT login first.' }
    if ((Read-Host "Allow the private Bridge connector to use this account? Type $ProfileId") -cne $ProfileId) { throw 'Profile was not enabled.' }
    $profile.enabled=$true
} elseif ($Action -eq 'Bind') {
    if (-not $ExpectedFingerprint -or (Get-ProfileIdentity).actualAccountFingerprint -cne $ExpectedFingerprint) {
        throw 'The supplied fingerprint does not match the current official Codex account observation.'
    }
    if ((Read-Host "Bind $ProfileId to $ExpectedFingerprint? Type $ProfileId") -cne $ProfileId) { throw 'Account binding was cancelled.' }
    $profile.expectedAccountFingerprint = $ExpectedFingerprint
} elseif ($Action -eq 'Disable') {
    $profile.enabled=$false
} elseif ($Action -eq 'SetDefault') {
    $config.defaultProfile=$ProfileId
} elseif ($Action -eq 'SetAccess') {
    $ids=@($config.projects | ForEach-Object id)
    if (@(@($ReadProjects)+@($EditProjects) | Where-Object { $_ -and $_ -cnotin $ids }).Count) {throw 'Unknown project ID.'}
    if (@($EditProjects | Where-Object { $_ -and $_ -cnotin $ReadProjects }).Count) {throw 'Write projects must also be readable.'}
    $profile.readProjects=@($ReadProjects | Where-Object { $_ } | Select-Object -Unique)
    $profile.editProjects=@($EditProjects | Where-Object { $_ } | Select-Object -Unique)
}
$pending=$policy+'.incoming-'+[guid]::NewGuid().ToString('N')
try {
    [IO.File]::WriteAllText($pending, ($config | ConvertTo-Json -Depth 40)+[Environment]::NewLine)
    if ([IO.File]::ReadAllText($policy) -cne $original) {throw 'Profile policy changed concurrently. Retry.'}
    [IO.File]::Move($pending,$policy,$true)
} finally { if(Test-Path -LiteralPath $pending -PathType Leaf){Remove-Item -LiteralPath $pending} }
[pscustomobject]@{profileId=$ProfileId;enabled=$profile.enabled;defaultProfile=$config.defaultProfile}
