import { spawnSync } from "node:child_process";
import { cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const recipes = {
  "android-debug-build": "assembleDebug",
  "android-unit-tests": "testDebugUnitTest",
  "android-lint": "lintDebug",
  "android-instrumented-tests": "connectedDebugAndroidTest",
};
const recipe = process.argv[2];
const policy = JSON.parse(readFileSync("/bridge-android.json", "utf8"));
const task = recipes[recipe];
if (!task || !["native", "capacitor"].includes(policy.mode) || !["standard", "fableshot"].includes(policy.layout)) {
  throw new Error("Unregistered Android recipe.");
}
const project = "/work/project";
const output = "/work/result";
const sdk = "/opt/android/sdk";
const gradleHome = "/work/gradle";
const gradleVersions = new Map([
  ["8.14.3", "bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531"],
  ["9.3.1", "b266d5ff6b90eada6dc3b20cb090e3731302e553a27c5d3e4df1f0d76beaff06"],
]);
const env = { ...process.env, CI: "true", HOME: "/work/home", ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
  ANDROID_USER_HOME: "/work/android-user", GRADLE_USER_HOME: gradleHome, GRADLE_RO_DEP_CACHE: "/opt/bridge/gradle",
  NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false",
  NPM_CONFIG_USERCONFIG: "/work/npm-user.conf", NPM_CONFIG_GLOBALCONFIG: "/work/npm-global.conf" };
const phase = value => console.log("BRIDGE_ANDROID_STAGE " + value);

function command(file, args, cwd, options = {}) {
  const result = spawnSync(file, args, { cwd, env, stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8", maxBuffer: 1024 * 1024 });
  if (result.error) throw result.error;
  if (!options.allowFailure && result.status !== 0) {
    if (options.capture) process.stderr.write(result.stderr || "");
    throw new Error("Android tool exited with code " + (result.status ?? 1) + ".");
  }
  return result;
}

function regular(path, cap) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || stat.size > cap) {
    throw new Error("An Android result is linked or exceeds its size limit.");
  }
}

function gradleVersion(android) {
  const wrapper = readFileSync(join(android, "gradle/wrapper/gradle-wrapper.properties"), "utf8");
  const urls = [...wrapper.matchAll(/^distributionUrl\s*=\s*https\\?:\/\/services\.gradle\.org\/distributions\/gradle-([\d.]+)-(bin|all)\.zip\s*$/gm)];
  const pinned = [...wrapper.matchAll(/^distributionSha256Sum\s*=\s*([a-f0-9]{64})\s*$/gm)];
  if (urls.length !== 1 || !gradleVersions.has(urls[0][1]) || pinned.length > 1 ||
      (pinned.length && (urls[0][2] !== "bin" || pinned[0][1] !== gradleVersions.get(urls[0][1])))) {
    throw new Error("The Android Gradle wrapper is not registered in the offline image.");
  }
  return urls[0][1];
}

function capacitorProject() {
  const web = join(project, "web");
  const config = JSON.parse(readFileSync(join(web, "capacitor.config.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(web, "package.json"), "utf8"));
  if (!/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(config.appId) || config.webDir !== "dist" || config.server?.url) {
    throw new Error("The registered Capacitor preset requires bundled local content.");
  }
  if (policy.layout === "fableshot") {
    const icon = join(web, "native/android", "fableshot_icon.png");
    if (!existsSync(icon)) throw new Error("Missing Capacitor icon in the captured inputs: web/native/android/fableshot_icon.png.");
    regular(icon, 4 * 1024 * 1024);
  }
  const lockHash = command("sha256sum", ["package-lock.json"], web, { capture: true }).stdout.split(" ")[0];
  if (lockHash !== readFileSync("/opt/bridge/web-package-lock.sha256", "utf8").trim()) {
    throw new Error("The captured web lockfile differs from the offline dependency image.");
  }
  cpSync("/opt/bridge/node_modules", join(web, "node_modules"), { recursive: true, verbatimSymlinks: true });
  phase("web_build");
  command("npm", ["run", "build"], web);
  phase("capacitor_sync");
  const android = join(web, "android");
  command(process.execPath, ["node_modules/@capacitor/cli/bin/capacitor", existsSync(android) ? "sync" : "add", "android"], web);
  if (policy.layout === "fableshot") installFableShotOverlay(web, android, config, pkg);
  return android;
}

function installFableShotOverlay(web, android, config, pkg) {
  if (config.appId !== "app.fableshot.android.webpilot" || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(pkg.version) ||
      !/^[1-9]\d{0,8}$/.test(pkg.config?.androidVersionCode)) {
    throw new Error("Invalid FableShot debug package metadata.");
  }
  const app = join(android, "app");
  const java = join(app, "src/main/java", config.appId.replaceAll(".", "/"));
  mkdirSync(java, { recursive: true });
  for (const name of ["MainActivity.java", "DocumentExportPlugin.java", "PracticeTimerSoundPlugin.java",
    "LocalRoomProbe.java", "LocalRoomProbePlugin.java", "LocalRoomSeriesStore.java"]) {
    copyFileSync(join(web, "native/android", name), join(java, name));
  }
  const drawable = join(app, "src/main/res/drawable-nodpi");
  mkdirSync(drawable, { recursive: true });
  copyFileSync(join(web, "native/android", "fableshot_icon.png"), join(drawable, "fableshot_icon.png"));
  const manifestPath = join(app, "src/main/AndroidManifest.xml");
  let manifest = readFileSync(manifestPath, "utf8").replace(/@mipmap\/ic_launcher(?:_round)?/g, "@drawable/fableshot_icon")
    .replace('android:allowBackup="true"', 'android:allowBackup="false"');
  for (const permission of ["WAKE_LOCK", "CAMERA", "ACCESS_NETWORK_STATE"]) {
    if (!manifest.includes("android.permission." + permission)) {
      manifest = manifest.replace("</manifest>", '    <uses-permission android:name="android.permission.' + permission + '" />\n</manifest>');
    }
  }
  if (!manifest.includes("android.hardware.camera")) {
    manifest = manifest.replace("</manifest>", '    <uses-feature android:name="android.hardware.camera" android:required="false" />\n</manifest>');
  }
  writeFileSync(manifestPath, manifest);
  const script = join(app, "build.gradle");
  writeFileSync(script, readFileSync(script, "utf8")
    .replace(/^(\s*versionName) "[^"]+"/m, '$1 "' + pkg.version + '"')
    .replace(/^(\s*versionCode) \d+/m, '$1 ' + pkg.config.androidVersionCode));
}

function junit(directory) {
  if (!existsSync(directory) || realpathSync(directory) !== directory) return false;
  const files = readdirSync(directory).filter(name => /^TEST-.+\.xml$/.test(name)).sort();
  if (!files.length || files.length > 2000) return false;
  let bytes = 0;
  const docs = [];
  const counts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const name of files) {
    const path = join(directory, name);
    regular(path, 8 * 1024 * 1024);
    const xml = readFileSync(path, "utf8").replace(/^\s*<\?xml[^?]*\?>\s*/, "").trim();
    bytes += Buffer.byteLength(xml);
    const header = /^<testsuite\b([^>]{0,12000})>/.exec(xml);
    if (bytes > 8 * 1024 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml) || !header || !xml.endsWith("</testsuite>")) {
      throw new Error("Invalid or oversized Android JUnit report.");
    }
    for (const key of Object.keys(counts)) counts[key] += Number(new RegExp('(?:^|\\s)' + key + '="(\\d{1,8})"').exec(header[1])?.[1] ?? 0);
    docs.push(xml);
  }
  const attrs = Object.entries(counts).map(([key, value]) => key + '="' + value + '"').join(" ");
  writeFileSync(join(output, "android-report.xml"), '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites ' + attrs + '>\n' +
    docs.join("\n") + "\n</testsuites>\n", { flag: "wx" });
  return counts.tests > 0;
}

function apk(android) {
  const folder = join(android, "app/build/outputs/apk/debug");
  const metadataPath = join(folder, "output-metadata.json");
  regular(metadataPath, 32 * 1024);
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const item = metadata.elements?.[0];
  if (metadata.variantName !== "debug" || metadata.elements.length !== 1 ||
      !/^[\w.-]+\.apk$/.test(item?.outputFile) || !/^[\w.-]+$/.test(metadata.applicationId) ||
      !Number.isSafeInteger(item.versionCode) || typeof item.versionName !== "string" ||
      !/^[\w.()+ -]{1,120}$/.test(item.versionName)) {
    throw new Error("The build did not produce one verified debug APK.");
  }
  const built = join(folder, item.outputFile);
  regular(built, 96 * 1024 * 1024);
  const tools = join(sdk, "build-tools/36.0.0");
  const badging = command(join(tools, "aapt"), ["dump", "badging", built], android, { capture: true }).stdout;
  const identity = /^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'/m.exec(badging);
  if (!identity || identity[1] !== metadata.applicationId || Number(identity[2]) !== item.versionCode || identity[3] !== item.versionName ||
      !/^application-debuggable\s*$/m.test(badging)) throw new Error("APK manifest does not match the debug build metadata.");
  command(join(tools, "apksigner"), ["verify", built], android);
  copyFileSync(built, join(output, "app-debug.apk"));
  writeFileSync(join(output, "android-app.json"), JSON.stringify({
    applicationId: identity[1], versionCode: item.versionCode, versionName: identity[3], debuggable: true,
  }), { flag: "wx" });
}

try {
  mkdirSync(output, { recursive: true });
  mkdirSync(env.HOME, { recursive: true });
  writeFileSync(env.NPM_CONFIG_USERCONFIG, "", { flag: "wx" });
  writeFileSync(env.NPM_CONFIG_GLOBALCONFIG, "", { flag: "wx" });
  phase("materializing");
  cpSync("/input", project, { recursive: true });
  const android = policy.mode === "capacitor" ? capacitorProject() : join(project, "android");
  const version = gradleVersion(android);
  env.JAVA_HOME = policy.mode === "capacitor" ? "/opt/jdk21" : "/opt/jdk17";
  env.PATH = env.JAVA_HOME + "/bin:" + env.PATH;
  if (recipe === "android-instrumented-tests") {
    if (!policy.instrumented || !existsSync("/opt/bridge/start-emulator")) throw new Error("No dedicated Android emulator is registered.");
    phase("starting_emulator");
    command("/opt/bridge/start-emulator", [], android);
  }
  phase("gradle");
  const aapt = version === "8.14.3" ? "8.13.0-13719691" : "9.1.1-14792394";
  const result = command("/opt/gradle/gradle-" + version + "/bin/gradle", [
    "--offline", "--no-daemon", "--console=plain", "--max-workers=2", "--stacktrace",
    "-Dorg.gradle.jvmargs=-Xmx1600m -Dfile.encoding=UTF-8", "-Dorg.gradle.java.installations.auto-download=false",
    "-Pkotlin.compiler.execution.strategy=in-process", "-Pandroid.aapt2FromMavenOverride=/opt/android/aapt2/" + aapt + "/aapt2",
    ...(policy.layout === "fableshot" && policy.mode === "native" ? ["-PfableshotFixtures=" + join(project, "docs/fixtures")] : []),
    ":app:" + task,
  ], android, { allowFailure: true });
  phase("collecting_android_results");
  const code = result.status ?? 1;
  if (recipe === "android-unit-tests" || recipe === "android-instrumented-tests") {
    const directory = join(android, "app/build", recipe === "android-unit-tests" ?
      "test-results/testDebugUnitTest" : "outputs/androidTest-results/connected/debug");
    if (!junit(directory) && code === 0) throw new Error("Android did not report any executed tests.");
  }
  if (recipe === "android-lint") {
    for (const suffix of ["xml", "html"]) {
      const report = join(android, "app/build/reports/lint-results-debug." + suffix);
      if (!existsSync(report) && code !== 0) continue;
      regular(report, 16 * 1024 * 1024);
      copyFileSync(report, join(output, "android-lint." + suffix));
    }
  }
  if (recipe === "android-debug-build" && code === 0) apk(android);
  process.exitCode = code;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
