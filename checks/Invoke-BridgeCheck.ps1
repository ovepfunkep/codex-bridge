[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('typecheck','unit-tests','web-build','browser-tests','visual-preview','android-debug-build','android-unit-tests')]
    [string]$Recipe
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
# Runs only in a local, pre-provisioned Linux build image as UID 10001.
$project = '/work/project'
$results = '/work/result'
New-Item -ItemType Directory -Path $project,$results | Out-Null
Get-ChildItem -LiteralPath '/input' | Copy-Item -Destination $project -Recurse
$env:CI = 'true'
$env:NPM_CONFIG_OFFLINE = 'true'
$env:NPM_CONFIG_AUDIT = 'false'
$env:NPM_CONFIG_FUND = 'false'
$env:GRADLE_USER_HOME = '/work/gradle-cache'

if ($Recipe.StartsWith('android-')) {
    if (-not $env:ANDROID_HOME -or -not (Test-Path -LiteralPath $env:ANDROID_HOME)) { throw 'The provisioned image has no Android SDK.' }
    if (-not (Test-Path -LiteralPath '/opt/bridge/gradle-cache')) { throw 'The provisioned image has no offline Gradle cache.' }
    Copy-Item -LiteralPath '/opt/bridge/gradle-cache' -Destination $env:GRADLE_USER_HOME -Recurse
    $task = if ($Recipe -eq 'android-debug-build') { ':app:assembleDebug' } else { ':app:testDebugUnitTest' }
    & gradle --offline --no-daemon --console=plain -p "$project/android" "-PfableshotFixtures=$project/docs/fixtures" $task
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    if ($Recipe -eq 'android-debug-build') {
        Copy-Item -LiteralPath "$project/android/app/build/outputs/apk/debug/app-debug.apk" -Destination "$results/app-debug.apk"
    } else {
        $report = "$project/android/app/build/test-results/testDebugUnitTest"
        if (Test-Path -LiteralPath $report) { Compress-Archive -LiteralPath $report -DestinationPath "$results/android-test-report.zip" }
    }
    exit 0
}

$lock = "$project/web/package-lock.json"
$installedLock = Get-Content -LiteralPath '/opt/bridge/web-package-lock.sha256' -Raw
if (-not (Test-Path -LiteralPath $lock) -or (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash -ine $installedLock.Trim()) {
    throw 'The web package lock does not match the provisioned offline dependencies.'
}
$dependencies = '/opt/bridge/node_modules'
if (!(Test-Path -LiteralPath $dependencies)) { $dependencies = '/opt/bridge/web-node_modules' }
Copy-Item -LiteralPath $dependencies -Destination "$project/web/node_modules" -Recurse
Set-Location -LiteralPath "$project/web"
switch ($Recipe) {
    'typecheck' { & node node_modules/typescript/bin/tsc --noEmit }
    'unit-tests' { & npm test }
    'web-build' { & npm run build }
    'visual-preview' { & node /opt/bridge/run-browser-preview.mjs }
    'browser-tests' {
        & npm run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $env:PLAYWRIGHT_JUNIT_OUTPUT_FILE = "$results/browser-report.xml"
        & npm run test:ui -- --reporter=line,junit
    }
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Recipe -eq 'web-build') { Compress-Archive -LiteralPath "$project/web/dist" -DestinationPath "$results/web.zip" }
exit 0
