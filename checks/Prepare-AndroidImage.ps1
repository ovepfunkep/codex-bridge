[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$Web,
    [Parameter(Mandatory)] [string]$DependencyCache,
    [Parameter(Mandatory)] [string]$Archives,
    [string]$Docker = (Get-Command docker.exe -ErrorAction Stop).Source,
    [string]$Tag = 'codex-bridge-android:rc15',
    [switch]$WarmFableShotLint
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$hostPipe = 'npipe:////./pipe/docker_engine'
$pins = [ordered]@{
    'platform-36_r02.zip' = '37607369a28c5b640b3a7998868d45898ebcb777565a0e85f9acf36f29631d2e'
    'build-tools_r35_linux.zip' = 'bd3a4966912eb8b30ed0d00b0cda6b6543b949d5ffe00bea54c04c81e1561d88'
    'build-tools_r36_linux.zip' = '5d9ac77fb6ff43d9da518a337b4fcf8f9097113df531d99ccefe80ef7ce8250b'
    'gradle-8.14.3-bin.zip' = 'bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531'
    'gradle-9.3.1-bin.zip' = 'b266d5ff6b90eada6dc3b20cb090e3731302e553a27c5d3e4df1f0d76beaff06'
    'aapt2-8.13.0-13719691-linux.jar' = 'c1aebd96a144313da65de675cc1f59041b41a52e844228d311bb580ed830b0d9'
    'aapt2-9.1.1-14792394-linux.jar' = 'e7ae17af6e4093c771243e82d66462353de87befaac206bfb43e557ac1c34440'
}
$lockPath = Join-Path (Resolve-Path -LiteralPath $Web).Path 'package-lock.json'
$manifest = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
foreach ($dependency in $manifest.packages.Values) {
    if ($dependency.link) { throw 'Linked npm dependencies are unavailable in the Android image.' }
    if ($dependency.resolved) {
        $uri = [Uri]$dependency.resolved
        if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'registry.npmjs.org' -or $uri.UserInfo -or !$dependency.integrity) {
            throw 'The Android image requires integrity-checked public npm dependencies.'
        }
    }
}
$cache = Get-Item -LiteralPath (Join-Path $DependencyCache 'modules-2')
if (!$cache.PSIsContainer -or ($cache.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Select a dedicated local Gradle modules-2 dependency cache.'
}
$entries = @(Get-ChildItem -LiteralPath $cache.FullName -Recurse -Force)
if ($entries.Count -gt 70000 -or ($entries | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) -or
    ($entries | Where-Object {!$_.PSIsContainer} | Measure-Object Length -Sum).Sum -gt 3GB) {
    throw 'The offline Gradle dependency cache contains links or exceeds its size limit.'
}
$context = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('bridge-android-image-' + [Guid]::NewGuid().ToString('N')))
try {
    $files = New-Item -ItemType Directory -Path (Join-Path $context.FullName 'archives')
    foreach ($pin in $pins.GetEnumerator()) {
        $file = Get-Item -LiteralPath (Join-Path $Archives $pin.Key)
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant() -ne $pin.Value) {
            throw ('Unverified Android toolchain archive ' + $pin.Key)
        }
        Copy-Item -LiteralPath $file.FullName -Destination $files.FullName
    }
    $checksums = $pins.GetEnumerator() | ForEach-Object { $_.Value + '  ' + $_.Key }
    [IO.File]::WriteAllText((Join-Path $files.FullName 'SHA256SUMS'), (($checksums -join "`n") + "`n"), [Text.Encoding]::ASCII)
    $offline = Join-Path $context.FullName 'offline-gradle/modules-2'
    [void][IO.Directory]::CreateDirectory($offline)
    foreach ($part in Get-ChildItem -LiteralPath $cache.FullName -Directory | Where-Object Name -Match '^(?:files-2\.1|metadata-2\.\d+)$') {
        Copy-Item -LiteralPath $part.FullName -Destination $offline -Recurse -Exclude '*.lock','gc.properties'
    }
    foreach ($name in 'package.json','package-lock.json') {
        $file = Get-Item -LiteralPath (Join-Path $Web $name)
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked npm manifests are unavailable.' }
        Copy-Item -LiteralPath $file.FullName -Destination $context.FullName
    }
    foreach ($name in 'Dockerfile.android','run-android-check.mjs','warm-android-lint.gradle') {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $context.FullName
    }
    $receipt = Join-Path $context.FullName 'image.txt'
    & $Docker --host $hostPipe build --iidfile $receipt --tag $Tag --build-arg "WARM_FABLESHOT_LINT=$([int]$WarmFableShotLint.IsPresent)" --file (Join-Path $context.FullName 'Dockerfile.android') $context.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the Android offline image.' }
    $image = (Get-Content -LiteralPath $receipt -Raw).Trim()
    if ($image -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Invalid build image ID.' }
    $probe = 'const net=require("node:net"); const fs=require("node:fs"); if(process.getuid()!==10001||fs.existsSync("/var/run/docker.sock"))process.exit(2); const s=net.createServer(c=>c.end());s.listen(0,"127.0.0.1",()=>{const c=net.connect(s.address().port,"127.0.0.1",()=>{c.end();s.close();console.log("Android container private loopback verified")});c.on("error",()=>process.exit(3));});setTimeout(()=>process.exit(4),5000).unref()'
    & $Docker --host $hostPipe run --rm --pull never --network none --user '10001:10001' --cap-drop ALL --security-opt no-new-privileges --entrypoint /usr/local/bin/node $image '-e' $probe
    if ($LASTEXITCODE -ne 0) { throw 'The Android runtime isolation probe failed.' }
    [pscustomobject]@{ ImageId=$image; Tag=$Tag; LockfileSha256=(Get-FileHash -LiteralPath $lockPath).Hash.ToLowerInvariant() }
} finally {
    $actual = (Resolve-Path -LiteralPath $context.FullName).Path
    if ($actual -eq $context.FullName -and $context.Name -match '^bridge-android-image-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
