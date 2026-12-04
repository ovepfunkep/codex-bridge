import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BridgeError, checkedRoot, samePath, type Project } from "./projects.js";

type Settings = NonNullable<NonNullable<Project["buildRunner"]>["android"]>;
export type AndroidRuntime = {
  sdk: string; cache: string; powershell: string; jdk: string; gradle: string; mode: "native" | "capacitor";
  capacitorWrapper?: string; npmRoot?: string;
};

export async function androidRuntime(settings: Settings, recipe: string): Promise<AndroidRuntime> {
  const mode = recipe === "android-unit-tests" ? "native" : settings.mode;
  const jdk = mode === "capacitor" ? settings.jdk21 : settings.jdk17;
  if (!jdk || (mode === "capacitor" && (!settings.capacitorWrapper || !settings.npmRoot))) throw new BridgeError("Capacitor needs a registered JDK 21, npm and an offline Gradle wrapper distribution.");
  const roots = await Promise.all([settings.sdk, settings.cache, jdk, settings.gradle, dirname(settings.powershell),
    ...(mode === "capacitor" ? [settings.capacitorWrapper!, settings.npmRoot!] : [])].map(checkedRoot));
  const [sdk, cache, javaHome, gradle, , capacitorWrapper, npmRoot] = roots;
  for (const [label, path] of [["Android SDK", join(sdk, "platforms", "android-36", "android.jar")],
    ["JDK", join(javaHome, "bin", "java.exe")], ["Gradle", join(gradle, "bin", "gradle.bat")],
    ...(npmRoot ? [["npm", join(npmRoot, "bin", "npm-cli.js")]] : [])]) {
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile() || stat.nlink !== 1 || !samePath(await realpath(path), path)) {
      throw new BridgeError("The registered Android tool is unavailable: " + label + ".");
    }
  }
  const shell = await lstat(settings.powershell).catch(() => null);
  if (!shell?.isFile() || shell.size > 64 * 1024 * 1024 || !samePath(await realpath(settings.powershell), settings.powershell) ||
      createHash("sha256").update(await readFile(settings.powershell)).digest("hex") !== settings.powershellSha256) {
    throw new BridgeError("The registered Android PowerShell executable is missing or its checksum changed.");
  }
  await checkedRoot(join(cache, "modules-2", "files-2.1"));
  return { sdk, cache, powershell: settings.powershell, jdk: javaHome, gradle, mode, capacitorWrapper, npmRoot };
}

export const runAndroid = String.raw`
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = $env:BRIDGE_ANDROID_SOURCE
$runtime = Join-Path $root 'bridge-runtime'
$out = Join-Path $runtime 'result'
$env:GRADLE_USER_HOME = Join-Path $runtime 'gradle-user'
$env:ANDROID_USER_HOME = Join-Path $runtime 'android-user'
$env:USERPROFILE = Join-Path $runtime 'user'
$env:HOME = $env:USERPROFILE
$env:TEMP = Join-Path $runtime 'tmp'
$env:TMP = $env:TEMP
$env:GRADLE_OPTS = '-Dorg.gradle.daemon=false -Dorg.gradle.java.installations.auto-download=false'
$env:NPM_CONFIG_CACHE = Join-Path $runtime 'npm-cache'
$env:NPM_CONFIG_OFFLINE = 'true'
$env:NPM_CONFIG_AUDIT = 'false'
$env:NPM_CONFIG_FUND = 'false'
$env:NPM_CONFIG_USERCONFIG = Join-Path $runtime 'empty.npmrc'
$env:NPM_CONFIG_GLOBALCONFIG = Join-Path $runtime 'empty-global.npmrc'
New-Item -ItemType Directory -Force -Path $out,$env:GRADLE_USER_HOME,$env:ANDROID_USER_HOME,$env:USERPROFILE,$env:TEMP | Out-Null
$task = if ($env:BRIDGE_ANDROID_RECIPE -eq 'android-debug-build') { ':app:assembleDebug' } else { ':app:testDebugUnitTest' }
$android = Join-Path $root 'android'
if ($env:BRIDGE_ANDROID_MODE -eq 'capacitor') {
    $dist = Join-Path $env:GRADLE_USER_HOME 'wrapper/dists/gradle-8.14.3-bin'
    New-Item -ItemType Directory -Force -Path $dist | Out-Null
    & (Join-Path $env:SystemRoot 'System32/robocopy.exe') $env:BRIDGE_CAPACITOR_WRAPPER $dist /E /XJ /R:0 /W:0 /XF '*.lck' /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -gt 7) { throw 'Offline Capacitor Gradle distribution could not be copied.' }
    $local = Join-Path $root '.tools'
    New-Item -ItemType Directory -Force -Path $local | Out-Null
    @{ToolchainRoot=$runtime;SdkRoot=$env:ANDROID_HOME;JdkHome=$env:JAVA_HOME;GradleUserHome=$env:GRADLE_USER_HOME} |
      ConvertTo-Json | Set-Content -LiteralPath (Join-Path $local 'android-toolchain.json')
    $npmShim = Join-Path $local 'web-npm/package/bin'
    New-Item -ItemType Directory -Force -Path $npmShim | Out-Null
    '{"type":"commonjs","private":true}' | Set-Content -LiteralPath (Join-Path (Split-Path $npmShim -Parent) 'package.json')
    'require(require("path").join(process.env.BRIDGE_NPM_ROOT, "bin", "npm-cli.js"));' |
      Set-Content -LiteralPath (Join-Path $npmShim 'npm-cli.js')
    if ($task -ne ':app:assembleDebug') { throw 'The registered Capacitor preparation script only provides a debug build.' }
    & (Join-Path $root 'web/scripts/build-android.ps1') -JdkHome $env:JAVA_HOME -Offline
    $android = Join-Path $runtime 'pilot-apk-web/android'
} else {
    & (Join-Path $env:BRIDGE_GRADLE 'bin/gradle.bat') --offline --no-daemon --console=plain --max-workers=2 -p $android "-PfableshotFixtures=$root/docs/fixtures" $task
    $gradleExit = $LASTEXITCODE
    if ($task -ne ':app:assembleDebug') {
        $reports = Join-Path $android 'app/build/test-results/testDebugUnitTest'
        if (Test-Path -LiteralPath $reports) { Compress-Archive -LiteralPath $reports -DestinationPath (Join-Path $out 'android-test-report.zip') }
    }
    if ($gradleExit -ne 0) { exit $gradleExit }
}
if ($task -eq ':app:assembleDebug') {
    Copy-Item -LiteralPath (Join-Path $android 'app/build/outputs/apk/debug/app-debug.apk') -Destination (Join-Path $out 'app-debug.apk')
}
exit 0
`;
