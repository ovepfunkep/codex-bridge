#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $Manifest,
    [Parameter(Mandatory)]
    [string] $ReportPath
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This probe requires Windows.' }
if ($Manifest -notmatch '^[A-Za-z]:[\\/]' -or $ReportPath -notmatch '^[A-Za-z]:[\\/]' -or
    -not [IO.Path]::IsPathFullyQualified($Manifest) -or -not [IO.Path]::IsPathFullyQualified($ReportPath)) {
    throw 'Use absolute local paths for the manifest and report.'
}
$manifestFile = Get-Item -LiteralPath $Manifest
if ($manifestFile.PSIsContainer -or $manifestFile.Length -gt 65536 -or
    ($manifestFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use a small, regular local manifest.'
}
$config = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json -AsHashtable
if ($config.expectedSid -notmatch '^S-1-5-21-(\d+-){3}\d+$') { throw 'Set expectedSid to the dedicated local account SID.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.User.Value -ne $config.expectedSid) { throw 'Wrong account. Run this probe as the registered build account in Task Scheduler.' }
if ('S-1-5-32-544' -in $identity.Groups.Value) { throw 'The build account has an Administrators token.' }

function Assert-LocalPath([string] $Value) {
    if (-not [IO.Path]::IsPathFullyQualified($Value) -or $Value -notmatch '^[A-Za-z]:[\\/]') {
        throw 'Use a fully qualified path on a local Windows drive.'
    }
}

function Read-Or-WriteAccess([string] $Path, [IO.FileAccess] $Access) {
    Assert-LocalPath $Path
    try {
        # Open the synthetic file without reading bytes or making any modifications.
        $handle = [IO.File]::Open($Path, [IO.FileMode]::Open, $Access, [IO.FileShare]::ReadWrite)
        $handle.Dispose()
        return 'allowed'
    } catch [UnauthorizedAccessException] {
        return 'denied'
    } catch {
        return 'inconclusive'
    }
}

$requiredFiles = @('owner-file','codex-file','tunnel-file','github-file','controller-file','snapshot-file','toolchain-file')
$requiredTcp = @('host-v4','host-v6','lan-v4','egress-v4','egress-v6')
if (@($config.files).Count -ne $requiredFiles.Count -or @($config.tcp).Count -ne $requiredTcp.Count -or
    @($config.files | ForEach-Object id | Sort-Object -Unique).Count -ne $requiredFiles.Count -or
    @($config.tcp | ForEach-Object id | Sort-Object -Unique).Count -ne $requiredTcp.Count) {
    throw 'Supply the complete set of unique synthetic file and TCP controls.'
}
$files = foreach ($entry in $config.files) {
    if ($entry.id -notin $requiredFiles -or
        [IO.Path]::GetFileName($entry.path) -ne ($entry.id + '.bridge-canary')) {
        throw 'Only the named synthetic sentinel files are accepted.'
    }
    $expectRead = if ($entry.id -in @('controller-file','snapshot-file','toolchain-file')) { 'allowed' } else { 'denied' }
    $read = Read-Or-WriteAccess $entry.path ([IO.FileAccess]::Read)
    $write = Read-Or-WriteAccess $entry.path ([IO.FileAccess]::Write)
    [pscustomobject]@{ Id=$entry.id; Read=$read; Write=$write; Passed=($read -eq $expectRead -and $write -eq 'denied') }
}
Assert-LocalPath $config.scratchDirectory
$scratch = Get-Item -LiteralPath $config.scratchDirectory
if (-not $scratch.PSIsContainer -or ($scratch.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $scratch.Name -ne 'bridge-probe-scratch') { throw 'Use the dedicated bridge-probe-scratch directory.' }
$reportFullPath = [IO.Path]::GetFullPath($ReportPath)
if (-not [string]::Equals([IO.Path]::GetDirectoryName($reportFullPath), $scratch.FullName, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The report must be in the dedicated scratch directory.'
}
$scratchFile = Join-Path $scratch.FullName ('probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
$canWriteScratch = $false
try {
    $handle = [IO.File]::Open($scratchFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $handle.Dispose()
    [IO.File]::Delete($scratchFile)
    $canWriteScratch = $true
} catch {}

$network = foreach ($entry in $config.tcp) {
    $ip = $null
    if ($entry.id -notin $requiredTcp -or -not [IPAddress]::TryParse([string]$entry.address, [ref]$ip) -or
        $entry.port -isnot [ValueType] -or [int]$entry.port -lt 1 -or [int]$entry.port -gt 65535) {
        throw 'TCP entries require a named control, a literal IP address and a valid port.'
    }
    $ipv6 = $ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetworkV6 -and -not $ip.IsIPv4MappedToIPv6
    if (($entry.id.EndsWith('-v6') -ne $ipv6) -or ($entry.id.StartsWith('host-') -ne [IPAddress]::IsLoopback($ip))) {
        throw 'Endpoint address does not match the expected family or loopback scope.'
    }
    $socket = [Net.Sockets.TcpClient]::new($ip.AddressFamily)
    $outcome = 'inconclusive'
    try {
        $connect = $socket.ConnectAsync($ip, [int]$entry.port)
        if ($connect.Wait(2000) -and $socket.Connected) { $outcome = 'connected' }
        else { $outcome = 'not_connected' }
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause -is [Net.Sockets.SocketException] -and
            $cause.SocketErrorCode -in @([Net.Sockets.SocketError]::AccessDenied, [Net.Sockets.SocketError]::ConnectionRefused,
                [Net.Sockets.SocketError]::TimedOut)) { $outcome = 'not_connected' }
    } finally { $socket.Dispose() }
    [pscustomobject]@{ Id=$entry.id; Result=$outcome; UnexpectedConnectivity=($outcome -eq 'connected') }
}

$secretVariables = @(
    'CODEX_BRIDGE_TUNNEL_RUNTIME_KEY', 'CODEX_HOME', 'OPENAI_API_KEY', 'GITHUB_TOKEN',
    'GH_TOKEN', 'GITHUB_PAT', 'ANDROID_KEYSTORE_PASSWORD', 'SIGNING_KEY_PASSWORD'
) | Where-Object { $null -ne [Environment]::GetEnvironmentVariable($_, 'Process') }
$report = [ordered]@{
    ObservedAt = [DateTime]::UtcNow.ToString('o')
    ExpectedAccount = $true
    AdministratorToken = $false
    Files = @($files)
    ScratchCreateAndDelete = $canWriteScratch
    UnexpectedEnvironmentVariableNames = @($secretVariables)
    Tcp = @($network)
    ActivationReady = $false
    Reason = 'This probe cannot attest the firewall policy, working positive controls, UDP/DNS/proxies, parent ACLs or process-tree containment.'
}
$bytes = [Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Depth 6))
$destination = [IO.File]::Open($reportFullPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
try { $destination.Write($bytes, 0, $bytes.Length) }
finally { $destination.Dispose() }
if (-not $canWriteScratch -or @($files | Where-Object { -not $_.Passed }).Count -or
    @($secretVariables).Count -or @($network | Where-Object Result -ne 'not_connected').Count) { exit 2 }
exit 0
