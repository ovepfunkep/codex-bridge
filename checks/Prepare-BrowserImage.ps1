[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string]$Web,
    [string]$Docker = (Get-Command docker.exe -ErrorAction Stop).Source
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$engine = 'npipe:////./pipe/docker_engine'
$webRoot = (Resolve-Path -LiteralPath $Web).Path
$lockPath = Join-Path $webRoot 'package-lock.json'
$policy = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
if ($policy.packages['node_modules/@playwright/test'].version -ne '1.65.0') {
    throw 'The web lockfile requires a different Playwright image.'
}
foreach ($dependency in $policy.packages.Values) {
    if ($dependency.resolved) {
        $uri = [Uri]$dependency.resolved
        if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'registry.npmjs.org' -or $uri.UserInfo -or !$dependency.integrity) {
            throw 'The lockfile must contain only integrity-checked public npm packages.'
        }
    }
    if ($dependency.link) { throw 'The browser image cannot contain linked dependencies.' }
}

$mode = & $Docker --host $engine info --format '{{.OSType}}'
if ($LASTEXITCODE -ne 0 -or $mode -ne 'linux') { throw 'The local Docker Linux engine is unavailable.' }

$context = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ('bridge-browser-build-' + [Guid]::NewGuid().ToString('N')))
$root = $context.FullName
try {
    foreach ($name in @('Dockerfile.browser','Invoke-BridgeCheck.ps1','browser-preview.mjs','run-browser-preview.mjs')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $root
    }
    foreach ($name in @('package.json','package-lock.json')) {
        $file = Get-Item -LiteralPath (Join-Path $webRoot $name)
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked web manifests are unavailable.' }
        Copy-Item -LiteralPath $file.FullName -Destination $root
    }
    $imageRecord = Join-Path $root 'image-id.txt'
    & $Docker --host $engine build --iidfile $imageRecord --file (Join-Path $root 'Dockerfile.browser') $root
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the local Playwright image.' }
    $image = (Get-Content -LiteralPath $imageRecord -Raw).Trim()
    if ($image -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'The local image ID is invalid.' }
    $probe = 'const http=require("node:http"); const { chromium } = require("/opt/bridge/node_modules/playwright"); (async()=>{ const server=http.createServer((_,r)=>r.end("<h1>Bridge browser probe</h1>")); let browser; try { await new Promise((ok,bad)=>{server.once("error",bad);server.listen(0,"127.0.0.1",ok)}); browser=await chromium.launch({timeout:12000}); const p=await browser.newPage(); await p.goto("http://127.0.0.1:"+server.address().port); if(await p.locator("h1").textContent()!=="Bridge browser probe") throw Error("loopback"); if(!(await p.screenshot()).subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex"))) throw Error("PNG"); console.log("Chromium and private loopback verified"); } finally { await browser?.close();server.close(); } })().catch(err=>{console.error(err.message);process.exitCode=1});'
    & $Docker --host $engine run --rm --pull never --network none --user '10001:10001' --cap-drop ALL --security-opt no-new-privileges --pids-limit 192 --memory 4g --cpus 2 --entrypoint /usr/local/bin/node $image '-e' $probe
    if ($LASTEXITCODE -ne 0) { throw 'Chromium and private loopback did not pass the synthetic check.' }
    [pscustomobject]@{ ImageId=$image; DockerExecutable=$Docker; LockfileSha256=(Get-FileHash -LiteralPath $lockPath).Hash.ToLowerInvariant() }
} finally {
    $actual = (Resolve-Path -LiteralPath $root).Path
    if ($actual -eq $root -and $context.Name -match '^bridge-browser-build-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
