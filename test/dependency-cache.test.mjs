import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { buildSnapshot } from "../checks/snapshot-build.mjs";

async function fixtureScratch() {
  // Windows MXC can give Node an AppContainer TEMP with braces in an ancestor.
  // The registered checks already provide XDG_CACHE_HOME under their writable snapshot.
  const rejected = [];
  for (const [label, path] of [["XDG_CACHE_HOME", process.env.XDG_CACHE_HOME], ["TEMP", tmpdir()]]) {
    if (!path || !isAbsolute(path)) { rejected.push(label + ": not absolute"); continue; }
    const physical = await realpath(path).catch(() => undefined);
    if (!physical || relative(path, physical)) { rejected.push(label + ": not physical"); continue; }
    const delimiters = [...new Set(physical.match(/[,\r\n\[\]{}*?]/g))];
    if (delimiters.length) { rejected.push(label + ": literal mount delimiters " + JSON.stringify(delimiters)); continue; }
    const scratch = await mkdtemp(join(physical, "bridge-npm-test-")).catch(() => undefined);
    if (scratch) return scratch;
    rejected.push(label + ": fixture creation failed");
  }
  throw new Error("No suitable SDK fixture scratch directory (" + rejected.join("; ") + ").");
}

const scratch = await fixtureScratch();
process.env.CODEX_BRIDGE_STATE = join(scratch, "state");
process.env.CODEX_BRIDGE_CONFIG = join(scratch, "projects.json");
await buildSnapshot({
  "projects": "src/projects.ts",
  "npm-dependencies": "src/npm-dependencies.ts",
  "dependency-cache": "src/dependency-cache.ts",
}, {
  outdir: scratch, outExtension: { ".js": ".mjs" },
  define: { "__filename": "import.meta.filename", "__dirname": "import.meta.dirname" },
  banner: { js: "import { createRequire as createCacheTestRequire } from 'node:module'; const require = createCacheTestRequire(import.meta.url);" },
});
const { dependencyFingerprint, npmDependencyPlan } = await import(pathToFileURL(join(scratch, "npm-dependencies.mjs")));
const { validateConfiguration, validateConfigurationWithSdkRegistry } = await import(pathToFileURL(join(scratch, "projects.mjs")));
const { checkedSdkInputs, provisionSdk, sdkInventory, provisionWindowsDependencies, provisionDockerDependencies } =
  await import(pathToFileURL(join(scratch, "dependency-cache.mjs")));
const sha = value => createHash("sha256").update(value).digest("hex");
const binary = value => Buffer.from(JSON.stringify(value));
function inputs(version = "1.0.0", dependency = "1.1.0", changes = {}) {
  const pkg = { name: "fixture-app", version, scripts: { postinstall: "never run this" }, dependencies: { "fixture-lib": dependency } };
  const entry = { version: dependency, resolved: "https://registry.npmjs.org/fixture-lib/-/fixture-lib-" + dependency + ".tgz",
    integrity: "sha512-" + Buffer.alloc(64, 1).toString("base64"), ...changes };
  const lock = { name: pkg.name, version, lockfileVersion: 3, packages: { "": { name: pkg.name, version, dependencies: pkg.dependencies },
    "node_modules/fixture-lib": entry } };
  return [binary(pkg), binary(lock)];
}

test("npm graph excludes application versions but binds dependency, integrity, options and runtime", () => {
  const original = npmDependencyPlan(...inputs());
  const release = npmDependencyPlan(...inputs("2.0.0"));
  assert.equal(original.graph, release.graph);
  assert.notEqual(original.rawLock, release.rawLock);
  assert.equal(original.manifestJson, release.manifestJson);
  assert.ok(!original.manifestJson.includes("postinstall"));
  assert.notEqual(dependencyFingerprint(original, "win32/x64"), dependencyFingerprint(original, "linux/x64"));
  assert.notEqual(original.graph, npmDependencyPlan(...inputs("1.0.0", "1.2.0")).graph);
  assert.notEqual(original.graph, npmDependencyPlan(...inputs("1.0.0", "1.1.0", {
    integrity: "sha512-" + Buffer.alloc(64, 2).toString("base64"),
  })).graph);
  const pkg = { ...JSON.parse(inputs()[0]), overrides: { "fixture-lib": "1.1.0" } };
  assert.notEqual(original.graph, npmDependencyPlan(binary(pkg), inputs()[1]).graph);
  assert.throws(() => npmDependencyPlan(...inputs("1.0.0", "1.1.0", { link: true })), /NPM_LOCK_POLICY/);
  assert.throws(() => npmDependencyPlan(...inputs("1.0.0", "1.1.0", { resolved: "https://example.invalid/a.tgz" })), /NPM_SOURCE_FORBIDDEN/);
  assert.throws(() => npmDependencyPlan(...inputs("1.0.0", "file:../project")), /NPM_SOURCE_FORBIDDEN/);
});

test("Windows and Docker reuse version-only seeds and prepare one new cache under concurrent requests", async () => {
  const base = "sha256:" + "a".repeat(64), built = "sha256:" + "b".repeat(64);
  const seedPath = join(scratch, "seed"), projectRoot = join(scratch, "project");
  await mkdir(seedPath);
  await mkdir(projectRoot);
  const [manifest, lock] = inputs();
  const seed = { manifest: join(seedPath, "package.json"), lockfile: join(seedPath, "package-lock.json"), sha256: sha(lock),
    windowsRuntime: { platform: process.platform, architecture: process.arch, node: process.version, abi: process.versions.modules } };
  await writeFile(seed.manifest, manifest);
  await writeFile(seed.lockfile, lock);
  const dependencies = join(seedPath, "node_modules");
  await mkdir(dependencies);
  const script = join(seedPath, "fixture-npm.cjs");
  const source = [
    'const fs=require("node:fs");',
    'if (!process.argv.includes("--ignore-scripts") || JSON.parse(fs.readFileSync("package.json")).scripts) process.exit(1);',
    'fs.mkdirSync("node_modules");',
    'fs.writeFileSync("node_modules/proof", JSON.parse(fs.readFileSync("package.json")).dependencies["fixture-lib"]);',
  ].join("\n");
  await writeFile(script, source);
  const project = { id: "fixture", root: projectRoot, trustedDeveloper: true, allowTasks: true,
    buildRunner: { dependencyCache: { update: "public_registry", seed, windowsNpm: { script, checksum: sha(source) } } } };
  const legacy = { dependencies, lockfileSha256: seed.sha256 };
  const same = npmDependencyPlan(...inputs("1.0.1"));
  const changed = npmDependencyPlan(...inputs("1.0.2", "1.2.0"));
  const active = () => false;
  assert.equal((await provisionWindowsDependencies(project, same, legacy, active)).source, "seed");
  const oldRuntime = { ...seed, windowsRuntime: { ...seed.windowsRuntime, node: "v0.0.0" } };
  const offline = { ...project, buildRunner: { dependencyCache: { ...project.buildRunner.dependencyCache, seed: oldRuntime, update: "offline" } } };
  await assert.rejects(() => provisionWindowsDependencies(offline, same, legacy, active), /NPM_DEPENDENCIES_UNAVAILABLE/);
  const win = await Promise.all([provisionWindowsDependencies(project, changed, legacy, active),
    provisionWindowsDependencies(project, changed, legacy, active)]);
  assert.deepEqual(win.map(x => x.source).sort(), ["cache", "prepared"]);
  assert.equal(win[0].key, win[1].key);
  assert.equal(await readFile(join(win[0].dependencies, "proof"), "utf8"), "1.2.0");

  let builds = 0, key;
  const ok = value => ({ code: 0, stdout: Buffer.from(value ?? ""), stderr: Buffer.alloc(0) });
  const docker = async (args) => {
    if (args[0] === "run") return ok(seed.sha256);
    if (args[1] === "tag") return ok();
    if (args[1] === "inspect") return ok(args[3].startsWith("{{index") ? key : args.at(-1) === built ? built : base);
    if (args[0] === "build") {
      const context = args.at(-1), dockerfile = await readFile(join(context, "Dockerfile"), "utf8");
      assert.deepEqual((await readdir(context)).sort(), ["Dockerfile", "package-lock.json", "package.json"]);
      assert.match(dockerfile, /--ignore-scripts/);
      key = /org\.codex-bridge\.npm-fingerprint=([a-f0-9]{64})/.exec(dockerfile)[1];
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(context, "package.json"), "utf8"))).sort(),
        ["dependencies", "name", "private", "version"]);
      await writeFile(args[args.indexOf("--iidfile") + 1], built, { flag: "wx" });
      builds++;
      return ok();
    }
    throw new Error("Unexpected fake Docker command.");
  };
  assert.equal((await provisionDockerDependencies(project, same, base, docker, active)).image, base);
  const linux = await Promise.all([provisionDockerDependencies(project, changed, base, docker, active),
    provisionDockerDependencies(project, changed, base, docker, active)]);
  assert.deepEqual(linux.map(x => x.source).sort(), ["cache", "prepared"]);
  assert.equal(linux[0].image, built);
  assert.equal(linux[0].key, linux[1].key);
  assert.equal(builds, 1);
});

test("SDK provisioning verifies the official source and exact bytes before publishing a project-approved read-only input", async () => {
  const android = "opencv-4.12.0-android-arm64", windows = "opencv-4.12.0-windows-x64";
  const root = join(scratch, "sdk-project");
  await mkdir(root);
  const valid = Buffer.from("synthetic package, no executable contents");
  const pins = { [android]: sha(valid), [windows]: sha(valid) };
  const project = { id:"fixture", label:"Fixture", root, files:["README.md"], allowTasks:true, trustedDeveloper:true,
    directEngineering:{ localChecks:[{ id:"native", recipe:"android-debug-build", instructions:"Synthetic check" }] },
    buildRunner:{ inputs:["README.md"], sdkInputs:{ native:[android] } } };
  const save = (projects = [project]) => writeFile(process.env.CODEX_BRIDGE_CONFIG, JSON.stringify({ projects, buildRunner:{ sdkPackages:pins } }));
  await save();
  const initialSdk = (await sdkInventory(project, "native")).packages[0];
  assert.equal(initialSdk.status, "missing", JSON.stringify(initialSdk));
  assert.deepEqual(await checkedSdkInputs(project, "unregistered"), []);
  assert.deepEqual(await checkedSdkInputs(project, "constructor"), []);
  await assert.rejects(() => checkedSdkInputs(project, "native"), /SDK_CACHE_MISSING/);

  const androidRequest = value => async (url, options) => {
    assert.equal(url, "https://repo.maven.apache.org/maven2/org/opencv/opencv/4.12.0/opencv-4.12.0.aar");
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    return new Response(value);
  };
  await assert.rejects(() => provisionSdk(android, androidRequest("changed")), /SHA-256 differs/);
  assert.equal((await sdkInventory(project, "native")).packages[0].status, "missing");
  const concurrent = await Promise.all([provisionSdk(android, androidRequest(valid)), provisionSdk(android, androidRequest(valid))]);
  assert.deepEqual(concurrent.map(result => result.source).sort(), ["cache", "prepared"]);
  const status = (await sdkInventory(project, "native")).packages[0];
  assert.equal(status.status, "ready");
  assert.equal(status.path, undefined);
  assert.equal(status.sha256, sha(valid));
  const [approved] = await checkedSdkInputs(project, "native");
  assert.equal(approved.variable, "BRIDGE_OPENCV_ANDROID_AAR");
  assert.deepEqual(await readFile(approved.path), valid);
  await writeFile(approved.path, "corrupt");
  await assert.rejects(() => checkedSdkInputs(project, "native"), /SDK_CACHE_INVALID/);

  const redirect = location => new Response(null, { status:302, headers:{ location } });
  await assert.rejects(() => provisionSdk(windows, async () => redirect("https://example.invalid/anything")), /SDK_SOURCE_UNVERIFIED/);
  const hits = [];
  const result = await provisionSdk(windows, async url => {
    hits.push(String(url));
    return hits.length === 1 ? redirect("https://release-assets.githubusercontent.com/github-production-release-asset/5108051/synthetic") : new Response(valid);
  });
  assert.match(hits[0], /^https:\/\/github\.com\/opencv\/opencv\/releases\/download\/4\.12\.0\//);
  assert.equal(hits.length, 2);
  assert.equal(result.sha256, sha(valid));

  await save([{ ...project, root:process.env.CODEX_BRIDGE_STATE }]);
  await assert.rejects(() => provisionSdk(windows, androidRequest(valid)), /SDK_CACHE_PATH_OVERLAP/);

  await save();
  const state = process.env.CODEX_BRIDGE_STATE;
  const invalidPath = pathToFileURL(join(scratch, "dependency-cache.mjs"));
  invalidPath.searchParams.set("fixture", "literal-mount");
  try {
    process.env.CODEX_BRIDGE_STATE = join(scratch, "state{fixture}");
    const { sdkInventory: invalidInventory } = await import(invalidPath);
    const rejected = (await invalidInventory(project, "native")).packages[0];
    assert.equal(rejected.status, "invalid");
    assert.equal(rejected.reasonCode, "SDK_CACHE_PATH_SYNTAX");
    assert.equal(rejected.path, undefined);
  } finally {
    process.env.CODEX_BRIDGE_STATE = state;
  }
});

test("CAM-05 registration and SDK provisioning distinguish the native ZIP from the Gradle AAR", async () => {
  const zip = "opencv-4.12.0-android-sdk-zip", aar = "opencv-4.12.0-android-arm64", recipe = "cam05-android-arm64";
  const data = Buffer.from("synthetic native SDK download");
  const pin = sha(data), base = "vision-lab/ports/cam05-core/";
  const project = {
    id: "fableshot", label: "FableShot fixture", root: join(scratch, "cam05-project"), files: ["README.md"],
    trustedDeveloper: true, allowTasks: true,
    buildRunner: {
      inputs: ["README.md"], sdkInputs: { [recipe]: [zip], "android-debug": [aar] },
      cam05: { [recipe]: {
        head: "a".repeat(40), archiveSha256: pin, cmakeVersion: "3.31.6", ndkVersion: "30.0.12345678",
        exports: ["cam05_a", "cam05_b", "cam05_c", "cam05_d", "cam05_e"],
        sourceFiles: { [base + "CMakeLists.txt"]: pin, [base + "core.cpp"]: pin, [base + "tests/cam05_test.c"]: pin },
        toolchain: { root: join(scratch, "toolchain-cam05"), sha256: pin },
        openCv: { root: join(scratch, "opencv-cam05"), sha256: pin },
      } },
    },
    directEngineering: { localChecks: [
      { id: recipe, recipe, instructions: "Synthetic native check" },
      { id: "android-debug", recipe: "android-debug-build", instructions: "Synthetic Gradle check" },
    ] },
  };
  const config = { projects: [project], buildRunner: { sdkPackages: { [zip]: pin, [aar]: "c".repeat(64) } } };
  assert.equal(validateConfiguration(config).projects[0].buildRunner.cam05[recipe].archiveSha256, pin);
  for (const change of [
    project => { project.buildRunner.sdkInputs[recipe] = [aar]; },
    project => { project.buildRunner.sdkInputs["android-debug"] = [zip]; },
    project => { project.buildRunner.cam05[recipe].archiveSha256 = "b".repeat(64); },
    project => { project.buildRunner.cam05[recipe].openCv.root = join(project.root, "tooling"); },
    project => { project.buildRunner.cam05[recipe].sourceFiles["web/other.cpp"] = pin; },
    project => { delete project.buildRunner.cam05[recipe].sourceFiles[base + "CMakeLists.txt"]; },
    project => { project.directEngineering.localChecks[0].timeoutSeconds = null; },
    project => { project.trustedDeveloper = false; },
  ]) {
    const bad = structuredClone(config);
    change(bad.projects[0]);
    assert.throws(() => validateConfiguration(bad), /CAM05_REGISTRATION_INVALID|SDK inputs require/);
  }
  await writeFile(process.env.CODEX_BRIDGE_CONFIG, JSON.stringify(config));
  assert.equal((await sdkInventory(project, recipe)).packages[0].status, "missing");
  const verified = await provisionSdk(zip, async url => {
    assert.equal(url, "https://github.com/opencv/opencv/releases/download/4.12.0/opencv-4.12.0-android-sdk.zip");
    return new Response(data);
  });
  assert.equal(verified.sha256, pin);
  assert.equal((await sdkInventory(project, recipe)).packages[0].status, "ready");
  assert.equal((await sdkInventory(project, "android-debug")).packages[0].status, "missing");
  const [approved] = await checkedSdkInputs(project, recipe);
  assert.equal(approved.id, zip);
  assert.deepEqual(await readFile(approved.path), data);

  const document = structuredClone(config);
  delete document.buildRunner;
  delete document.projects[0].buildRunner.sdkInputs;
  const registryPath = join(process.env.CODEX_BRIDGE_STATE, "sdk-registry.json");
  await writeFile(registryPath, JSON.stringify({
    packages: config.buildRunner.sdkPackages, projects: { fableshot: project.buildRunner.sdkInputs },
  }));
  try {
    assert.deepEqual((await validateConfigurationWithSdkRegistry(document)).projects[0].buildRunner.sdkInputs, project.buildRunner.sdkInputs);
    document.projects[0].archivedPaths = [base.slice(0, -1)];
    await assert.rejects(() => validateConfigurationWithSdkRegistry(document), /CAM05_REGISTRATION_INVALID/);
  } finally { await unlink(registryPath); }
});
