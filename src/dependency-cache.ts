import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { database, healthyOwner, transaction } from "./engineering.js";
import { dependencyFingerprint, npmDependencyPlan, npmInstallArgs, rawDependencyLockHash, type NpmDependencyPlan } from "./npm-dependencies.js";
import { BridgeError, checkedRoot, configuration, redact, samePath, sdkRecipe, stateRoot, type Project } from "./projects.js";
import { absent, readExactFile } from "./structural-files.js";

type Policy = NonNullable<NonNullable<Project["buildRunner"]>["dependencyCache"]>;
type DockerCommand = (args: string[], timeoutMs: number, capacity?: number) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const receiptSchema = z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/), image: z.string().regex(imagePattern) });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const timeout = 300_000;

type SdkId = z.infer<typeof sdkRecipe>;
type SdkPin = NonNullable<NonNullable<Awaited<ReturnType<typeof configuration>>["buildRunner"]>["sdkPackages"]>;
const sdkRecipes = {
  "opencv-4.12.0-windows-x64": {
    name: "opencv-4.12.0-windows.exe", variable: "BRIDGE_OPENCV_WINDOWS_X64_PACKAGE",
    url: "https://github.com/opencv/opencv/releases/download/4.12.0/opencv-4.12.0-windows.exe", limit: 512 * 1024 ** 2,
  },
  "opencv-4.12.0-android-arm64": {
    name: "opencv-4.12.0.aar", variable: "BRIDGE_OPENCV_ANDROID_AAR",
    url: "https://repo.maven.apache.org/maven2/org/opencv/opencv/4.12.0/opencv-4.12.0.aar", limit: 256 * 1024 ** 2,
  },
  "opencv-4.12.0-android-sdk-zip": {
    name: "opencv-4.12.0-android-sdk.zip", variable: "BRIDGE_OPENCV_ANDROID_SDK_ZIP",
    url: "https://github.com/opencv/opencv/releases/download/4.12.0/opencv-4.12.0-android-sdk.zip", limit: 512 * 1024 ** 2,
  },
} as const;
const sdkCache = join(stateRoot, "sdk-packages");

export function sdkInputsForCheck(project: Project, checkId: string): SdkId[] {
  const inputs = project.buildRunner?.sdkInputs;
  return inputs && Object.hasOwn(inputs, checkId) ? inputs[checkId] : [];
}

function isWithin(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
}

function sdkCachePath(projects: Project[], id: SdkId, sha256: string) {
  sdkRecipe.parse(id);
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw new BridgeError("SDK_PIN_MISSING: configure the official SDK SHA-256 locally.");
  if (projects.some(project => isWithin(project.root, sdkCache) || isWithin(sdkCache, project.root))) {
    throw new BridgeError("SDK_CACHE_PATH_OVERLAP: the SDK cache must be outside project roots.");
  }
  if (/[,\r\n\[\]{}*?]/.test(sdkCache)) {
    throw new BridgeError("SDK_CACHE_PATH_SYNTAX: the SDK cache must be suitable for literal sandbox mounts.");
  }
  return join(sdkCache, id, sha256);
}

async function verifySdkFile(directory: string, id: SdkId, sha256: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const recipe = sdkRecipes[id];
  // On Windows a physical-path lookup for an absent directory can fail with
  // a different error than lstat. Preserve the missing/invalid distinction.
  const directoryStat = await lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())
    throw new BridgeError("SDK_CACHE_INVALID: unexpected SDK package directory.");
  const path = join(await checkedRoot(directory), recipe.name);
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > recipe.limit ||
      !samePath(path, await realpath(path))) throw new BridgeError("SDK_CACHE_INVALID: unexpected SDK package file.");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    const unchanged = (stat: typeof before) => stat.isFile() && stat.nlink === 1 && stat.dev === before.dev &&
      stat.ino === before.ino && stat.size === before.size && stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs;
    if (!unchanged(opened)) throw new BridgeError("SDK_CACHE_INVALID: SDK package changed during verification.");
    const hash = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false, end: opened.size - 1, signal })) hash.update(bytes);
    if (hash.digest("hex") !== sha256 || !unchanged(await lstat(path)) || !samePath(path, await realpath(path))) {
      throw new BridgeError("SDK_CACHE_INVALID: SDK package SHA-256 differs from the owner pin.");
    }
    return { id, sha256, bytes: before.size, path, name: recipe.name, variable: recipe.variable };
  } finally { await handle.close(); }
}

function sdkStatus(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "invalid";
}

export async function sdkInventory(project: Project, checkId?: string, signal?: AbortSignal) {
  const config = await configuration();
  const inputs = project.buildRunner?.sdkInputs ?? {};
  const ids = [...new Set(checkId ? sdkInputsForCheck(project, checkId) : Object.values(inputs).flat())];
  const packages = await Promise.all(ids.map(async id => {
    const recipe = sdkRecipes[id], pin = config.buildRunner?.sdkPackages?.[id];
    const base = { id, source: recipe.url, filename: recipe.name, sha256: pin ?? null,
      checks: Object.keys(inputs).filter(check => inputs[check].includes(id)) };
    if (!pin) return { ...base, status: "pin_missing", remedy: "Set an independently verified SHA-256 in the local SDK registry." };
    try {
      const { bytes } = await verifySdkFile(sdkCachePath(config.projects, id, pin), id, pin, signal);
      return { ...base, bytes, status: "ready" };
    } catch (error) {
      signal?.throwIfAborted();
      const status = sdkStatus(error);
      const errno = (error as NodeJS.ErrnoException)?.code;
      const reasonCode = typeof errno === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(errno) ? errno
        : error instanceof BridgeError ? /^SDK_[A-Z_]+(?=:)/.exec(error.message)?.[0] ?? "SDK_PATH_VERIFICATION_FAILED"
        : "SDK_VERIFICATION_FAILED";
      return { ...base, status, reasonCode, remedy: status === "missing" ? "Run provision-sdk " + id + " in the local owner terminal."
        : "Check the dedicated cache path and remove damaged bytes locally before provisioning." };
    }
  }));
  return { ready: packages.every(pkg => pkg.status === "ready"), packages };
}

export async function checkedSdkInputs(project: Project, checkId: string, signal?: AbortSignal) {
  const ids = sdkInputsForCheck(project, checkId);
  if (!ids.length) return [];
  const config = await configuration();
  const current = config.projects.find(item => item.id === project.id);
  if (!current?.trustedDeveloper || !current.allowTasks ||
      JSON.stringify(sdkInputsForCheck(current, checkId)) !== JSON.stringify(ids)) {
    throw new BridgeError("SDK_POLICY_CHANGED: SDK input registration changed. Submit the check again.");
  }
  return Promise.all(ids.map(async id => {
    const pin = config.buildRunner?.sdkPackages?.[id];
    if (!pin) throw new BridgeError("SDK_PIN_MISSING: configure a local SHA-256 pin for " + id + ".");
    const directory = sdkCachePath(config.projects, id, pin);
    try { return await verifySdkFile(directory, id, pin, signal); }
    catch (error) {
      signal?.throwIfAborted();
      if (sdkStatus(error) === "missing")
        throw new BridgeError("SDK_CACHE_MISSING: run provision-sdk " + id + " in the local owner terminal.");
      throw new BridgeError("SDK_CACHE_INVALID: inspect the dedicated cache for " + id + " and remove damaged bytes locally before provisioning.");
    }
  }));
}

async function sdkResponse(id: SdkId, signal: AbortSignal, request: typeof fetch) {
  const options = { signal, redirect: "manual", credentials: "omit" } as const;
  const initial = await request(sdkRecipes[id].url, options);
  if (id !== "opencv-4.12.0-windows-x64" || ![301, 302, 303, 307, 308].includes(initial.status)) return initial;
  await initial.body?.cancel();
  const location = initial.headers.get("location");
  const url = location && URL.canParse(location) ? new URL(location) : null;
  if (!url || url.origin !== "https://release-assets.githubusercontent.com" || url.username || url.password ||
      url.hash || !/^\/github-production-release-asset\/5108051\/[\w-]+$/.test(url.pathname)) {
    throw new BridgeError("SDK_SOURCE_UNVERIFIED: GitHub redirected outside the official OpenCV release asset endpoint.");
  }
  return request(url, options);
}

// Only the independently launched local CLI calls this function. Checks can verify and consume existing bytes.
export async function provisionSdk(id: SdkId, request: typeof fetch = fetch) {
  const config = await configuration();
  const pins: SdkPin = config.buildRunner?.sdkPackages ?? {};
  const pin = pins[id];
  if (!pin) throw new BridgeError("SDK_PIN_MISSING: configure the official SDK SHA-256 locally.");
  const target = sdkCachePath(config.projects, id, pin);
  try { return sdkProvisionResult(await verifySdkFile(target, id, pin), "cache"); }
  catch (error) {
    if (!await absent(target)) throw new BridgeError("SDK_CACHE_INVALID: remove the damaged cache entry locally before provisioning.");
    if (sdkStatus(error) !== "missing") throw error;
  }
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await checkedRoot(stateRoot);
  const parent = join(sdkCache, id);
  for (const directory of [sdkCache, parent]) {
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await checkedRoot(directory);
  }
  // Concurrent installs of the same pin can safely share the winner's immutable, verified entry.
  return lease(parent, pin, () => false, async () => {
    if (!await absent(target)) return sdkProvisionResult(await verifySdkFile(target, id, pin), "cache");
    const staging = await mkdtemp(join(parent, "pending-"));
    const recipe = sdkRecipes[id];
    const path = join(staging, recipe.name);
    try {
      const response = await sdkResponse(id, AbortSignal.timeout(timeout), request);
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new BridgeError("SDK_DOWNLOAD_FAILED: the official server did not return a complete package.");
      }
      // The public file is read through an isolated bind mount by a different UID on Linux.
      const handle = await open(path, "wx", 0o644);
      const reader = response.body.getReader();
      try {
        let total = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > recipe.limit) throw new BridgeError("SDK_DOWNLOAD_LIMIT: the download exceeded the recipe byte limit.");
          await handle.writeFile(part.value);
        }
        await handle.sync();
      } finally {
        await reader.cancel().catch(() => undefined);
        await handle.close();
      }
      const verified = await verifySdkFile(staging, id, pin);
      const latest = await configuration();
      if (latest.buildRunner?.sdkPackages?.[id] !== pin || sdkCachePath(latest.projects, id, pin) !== target)
        throw new BridgeError("SDK_POLICY_CHANGED: the owner's SDK registration changed during download.");
      await rename(staging, target);
      return sdkProvisionResult(verified, "prepared");
    } finally {
      await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      await rmdir(staging).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    }
  });
}

function sdkProvisionResult({ id, sha256, bytes }: Awaited<ReturnType<typeof verifySdkFile>>, source: "cache" | "prepared") {
  return { id, sha256, bytes, source };
}

async function cacheRoot(project: Project, backend: string) {
  const parent = join(stateRoot, "dependency-cache", backend, project.id);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  return checkedRoot(parent);
}

async function lease<T>(parent: string, key: string, cancelled: () => boolean, prepare: () => Promise<T>) {
  const db = database();
  db.exec("CREATE TABLE IF NOT EXISTS dependency_cache_leases(scope TEXT PRIMARY KEY,pid INTEGER NOT NULL)");
  const scope = join(parent, key);
  const started = Date.now();
  for (;;) {
    if (cancelled()) throw new BridgeError("NPM_PREPARATION_CANCELLED: dependency preparation was cancelled.");
    const reserved = transaction(() => {
      const row = db.prepare("SELECT pid FROM dependency_cache_leases WHERE scope=?").get(scope);
      if (row && healthyOwner(Number(row.pid))) return false;
      db.prepare("INSERT OR REPLACE INTO dependency_cache_leases VALUES (?,?)").run(scope, process.pid);
      return true;
    });
    if (reserved) break;
    if (Date.now() - started > timeout + 30_000) throw new BridgeError("NPM_CACHE_BUSY: another check is preparing this dependency fingerprint.");
    await wait(350);
  }
  try { return await prepare(); }
  finally { db.prepare("DELETE FROM dependency_cache_leases WHERE scope=? AND pid=?").run(scope, process.pid); }
}

async function externalFile(path: string, limit: number) {
  const paths = (await configuration()).projects.map(item => item.root);
  if (paths.some(root => {
    const rel = relative(root, path);
    return !rel || (!isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."));
  })) throw new BridgeError("NPM_TOOL_POLICY: dependency provisioning paths must be outside all project roots.");
  return readExactFile(await checkedRoot(dirname(path)), basename(path), limit);
}

async function matchesSeed(policy: Policy, plan: NpmDependencyPlan, rawLock: string) {
  if (!policy.seed || policy.seed.sha256 !== rawLock) return false;
  const [manifest, lock] = await Promise.all([externalFile(policy.seed.manifest, 4 * 1024 * 1024), externalFile(policy.seed.lockfile, 4 * 1024 * 1024)]);
  if (rawDependencyLockHash(lock) !== rawLock) throw new BridgeError("NPM_SEED_INVALID: the saved provisioning lock SHA-256 differs.");
  return npmDependencyPlan(manifest, lock).graph === plan.graph;
}

async function writePlan(directory: string, plan: NpmDependencyPlan) {
  await writeFile(join(directory, "package.json"), plan.manifestJson, { flag: "wx" });
  await writeFile(join(directory, "package-lock.json"), plan.lockJson, { flag: "wx" });
}

function requireRegistry(project: Project, policy: Policy) {
  if (!project.trustedDeveloper || !project.allowTasks || policy.update !== "public_registry") {
    throw new BridgeError("NPM_DEPENDENCIES_UNAVAILABLE: no matching offline cache and public-registry preparation is disabled locally.");
  }
}

async function withStaging<T>(parent: string, prepare: (directory: string) => Promise<T>) {
  const directory = await mkdtemp(join(parent, "preparing-"));
  try { return await prepare(directory); }
  finally {
    if (!await absent(directory)) {
      const physical = await checkedRoot(directory);
      if (!samePath(parent, dirname(physical))) throw new BridgeError("NPM_CACHE_PATH: unexpected staging root.");
      await rm(physical, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
    }
  }
}

export async function provisionWindowsDependencies(project: Project, plan: NpmDependencyPlan,
  legacy: { dependencies?: string; lockfileSha256?: string }, cancelled: () => boolean) {
  const policy = project.buildRunner!.dependencyCache!;
  const runtime = { platform: process.platform, architecture: process.arch, node: process.version, abi: process.versions.modules };
  const key = dependencyFingerprint(plan, JSON.stringify({ ...runtime, npm: policy.windowsNpm?.checksum ?? "seed" }));
  const declared = policy.seed?.windowsRuntime;
  const seedRuntimeMatches = declared && declared.platform === runtime.platform && declared.architecture === runtime.architecture &&
    declared.node === runtime.node && declared.abi === runtime.abi;
  if (seedRuntimeMatches && legacy.dependencies && legacy.lockfileSha256 && await matchesSeed(policy, plan, legacy.lockfileSha256)) {
    const seedDependencies = legacy.dependencies;
    if (!await absent(seedDependencies)) return { key, source: "seed", dependencies: await checkedRoot(seedDependencies) };
  }
  const parent = await cacheRoot(project, "windows"), target = join(parent, key);
  return lease(parent, key, cancelled, async () => {
    if (!await absent(target)) {
      const root = await checkedRoot(target);
      if ((await readExactFile(root, "receipt.json", 256)).toString("utf8") !== key) {
        throw new BridgeError("NPM_CACHE_INVALID: the prepared Windows cache receipt differs.");
      }
      return { key, source: "cache", dependencies: await checkedRoot(join(root, "node_modules")) };
    }
    requireRegistry(project, policy);
    if (!policy.windowsNpm || rawDependencyLockHash(await externalFile(policy.windowsNpm.script, 1024 * 1024)) !== policy.windowsNpm.checksum) {
      throw new BridgeError("NPM_TOOL_UNAVAILABLE: the locally approved Windows npm launcher is missing or has changed.");
    }
    return withStaging(parent, async directory => {
      await writePlan(directory, plan);
      const userConfig = join(directory, "user.npmrc"), globalConfig = join(directory, "global.npmrc");
      await writeFile(userConfig, "", { flag: "wx" });
      await writeFile(globalConfig, "", { flag: "wx" });
      const system = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
      const vars = { SystemRoot: system, WINDIR: system, ComSpec: join(system, "System32", "cmd.exe"),
        PATH: [dirname(process.execPath), join(system, "System32")].join(";"), HOME: directory, USERPROFILE: directory,
        TEMP: directory, TMP: directory, NPM_CONFIG_UPDATE_NOTIFIER: "false" };
      await new Promise<void>((resolve, reject) => {
        const child = execFile(process.execPath, ["--preserve-symlinks-main", policy.windowsNpm!.script, ...npmInstallArgs, "--userconfig=" + userConfig,
          "--globalconfig=" + globalConfig, "--cache=" + join(directory, "npm-cache")],
          { cwd: directory, env: vars, windowsHide: true, maxBuffer: 128 * 1024, timeout }, (error, _, stderr) => {
            clearInterval(timer);
            if (error) reject(new BridgeError((cancelled() ? "NPM_PREPARATION_CANCELLED" : error.killed ? "NPM_PREPARATION_TIMEOUT" :
              "NPM_INSTALL_FAILED") + ": npm ci could not prepare the Windows cache. " + npmDiagnostic(stderr)));
            else resolve();
          });
        const timer = setInterval(() => { if (cancelled()) child.kill(); }, 250);
      });
      if (cancelled()) throw new BridgeError("NPM_PREPARATION_CANCELLED: dependency preparation was cancelled.");
      await checkedRoot(join(directory, "node_modules"));
      const publish = join(directory, "publish");
      await mkdir(publish);
      await rename(join(directory, "node_modules"), join(publish, "node_modules"));
      await writeFile(join(publish, "receipt.json"), key, { flag: "wx" });
      await rename(publish, target);
      return { key, source: "prepared", dependencies: await checkedRoot(join(target, "node_modules")) };
    });
  });
}

function npmDiagnostic(stderr: string) {
  const codes = [...new Set(redact(stderr).match(/\b(?:EINTEGRITY|ENOTFOUND|ETIMEDOUT|ECONNRESET|ENOSPC|ERESOLVE|EBADPLATFORM|EUSAGE|E401|E403|E404|SELF_SIGNED_CERT_IN_CHAIN)\b/g))];
  return codes.join(", ");
}

const probe = 'const fs=require("node:fs");try{process.stdout.write(fs.readFileSync("/opt/bridge/web-package-lock.sha256","utf8").trim())}catch{process.exitCode=2}';

export async function provisionDockerDependencies(project: Project, plan: NpmDependencyPlan, base: string,
  docker: DockerCommand, cancelled: () => boolean) {
  if (!imagePattern.test(base)) throw new BridgeError("NPM_TOOL_POLICY: expected an immutable Docker image ID.");
  const policy = project.buildRunner!.dependencyCache!;
  const key = dependencyFingerprint(plan, "docker:" + base);
  const parent = await cacheRoot(project, "docker"), target = join(parent, key);
  return lease(parent, key, cancelled, async () => {
    if (!await absent(target)) {
      const root = await checkedRoot(target);
      const receipt = receiptSchema.parse(JSON.parse((await readExactFile(root, "receipt.json", 1024)).toString("utf8")));
      if (receipt.key !== key) throw new BridgeError("NPM_CACHE_INVALID: the Docker dependency receipt differs.");
      const image = await docker(["image", "inspect", "--format", "{{.Id}}", receipt.image], 7_000, 1024);
      if (image.code === 0 && image.stdout.toString().trim() === receipt.image) return { key, source: "cache", image: receipt.image };
      await unlink(join(root, "receipt.json"));
      await rmdir(root);
    }
    const original = await docker(["run", "--rm", "--pull", "never", "--network", "none", "--read-only",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "10001:10001", "--entrypoint", "/usr/local/bin/node",
      base, "-e", probe], 12_000, 4096);
    const originalHash = original.stdout.toString().trim();
    let image = base, source = "seed";
    if (original.code !== 0 || !await matchesSeed(policy, plan, originalHash)) {
      requireRegistry(project, policy);
      source = "prepared";
      image = await withStaging(parent, async directory => {
        await writePlan(directory, plan);
        // Only these two JSON files are copied. Project scripts, credentials and configuration never enter the build context.
        const tag = "codex-bridge-npm-base:" + base.slice(7);
        const tagged = await docker(["image", "tag", base, tag], 8_000, 1024);
        const identity = await docker(["image", "inspect", "--format", "{{.Id}}", tag], 7_000, 1024);
        if (tagged.code !== 0 || identity.code !== 0 || identity.stdout.toString().trim() !== base) {
          throw new BridgeError("NPM_BASE_IMAGE_INVALID: the dependency builder could not pin the registered base.");
        }
        const dockerfile = [
          "FROM " + tag, "USER root", "WORKDIR /opt/bridge/npm-provisioning",
          "COPY --chown=10001:10001 package.json package-lock.json ./",
          "RUN chown 10001:10001 /opt/bridge/npm-provisioning",
          "USER 10001:10001",
          "RUN touch /tmp/bridge-npm-user /tmp/bridge-npm-global && /usr/bin/env -i HOME=/opt/bridge/npm-provisioning PATH=/usr/local/bin:/usr/bin:/bin NPM_CONFIG_UPDATE_NOTIFIER=false " +
            "/usr/local/bin/npm " + npmInstallArgs.join(" ") + " --userconfig=/tmp/bridge-npm-user --globalconfig=/tmp/bridge-npm-global --cache=/tmp/bridge-npm-cache",
          "USER root",
          "RUN rm -rf /opt/bridge/node_modules /tmp/bridge-npm-cache && mv node_modules /opt/bridge/node_modules && rm package.json package-lock.json",
          "USER 10001:10001", "WORKDIR /work", "LABEL org.codex-bridge.npm-fingerprint=" + key,
        ].join("\n");
        await writeFile(join(directory, "Dockerfile"), dockerfile, { flag: "wx" });
        const iid = join(directory, "image-id");
        const build = await docker(["build", "--pull=false", "--network", "default", "--iidfile", iid, directory], timeout, 128 * 1024);
        if (build.code !== 0) throw new BridgeError("NPM_DOCKER_INSTALL_FAILED: npm ci could not prepare the image. " + npmDiagnostic(build.stderr.toString("utf8")));
        const built = (await readFile(iid, "utf8")).trim();
        if (!imagePattern.test(built)) throw new BridgeError("NPM_IMAGE_INVALID: provisioning did not produce an immutable image.");
        const verified = await docker(["image", "inspect", "--format", '{{index .Config.Labels "org.codex-bridge.npm-fingerprint"}}', built], 6_000, 1024);
        if (verified.code !== 0 || verified.stdout.toString().trim() !== key) throw new BridgeError("NPM_IMAGE_INVALID: the built image receipt differs.");
        return built;
      });
    }
    if (cancelled()) throw new BridgeError("NPM_PREPARATION_CANCELLED: dependency preparation was cancelled.");
    await withStaging(parent, async directory => {
      await writeFile(join(directory, "receipt.json"), JSON.stringify({ key, image }), { flag: "wx" });
      await rename(directory, target);
    });
    return { key, source, image };
  });
}
