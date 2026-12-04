import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const scratch = await mkdtemp(join(tmpdir(), "bridge-npm-test-"));
process.env.CODEX_BRIDGE_STATE = join(scratch, "state");
process.env.CODEX_BRIDGE_CONFIG = join(scratch, "projects.json");
await build({
  entryPoints: [
    fileURLToPath(new URL("../src/npm-dependencies.ts", import.meta.url)),
    fileURLToPath(new URL("../src/dependency-cache.ts", import.meta.url)),
  ],
  outdir: scratch, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", target: "node24",
  define: { "__filename": "import.meta.filename", "__dirname": "import.meta.dirname" },
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
const { dependencyFingerprint, npmDependencyPlan } = await import(pathToFileURL(join(scratch, "npm-dependencies.mjs")));
const { provisionWindowsDependencies, provisionDockerDependencies } = await import(pathToFileURL(join(scratch, "dependency-cache.mjs")));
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
