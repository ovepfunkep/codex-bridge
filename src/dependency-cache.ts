import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { database, healthyOwner, transaction } from "./engineering.js";
import { dependencyFingerprint, npmDependencyPlan, npmInstallArgs, rawDependencyLockHash, type NpmDependencyPlan } from "./npm-dependencies.js";
import { BridgeError, checkedRoot, configuration, redact, samePath, stateRoot, type Project } from "./projects.js";
import { absent, readExactFile } from "./structural-files.js";

type Policy = NonNullable<NonNullable<Project["buildRunner"]>["dependencyCache"]>;
type DockerCommand = (args: string[], timeoutMs: number, capacity?: number) => Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }>;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
const receiptSchema = z.strictObject({ key: z.string().regex(/^[a-f0-9]{64}$/), image: z.string().regex(imagePattern) });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const timeout = 300_000;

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
        const child = execFile(process.execPath, [policy.windowsNpm!.script, ...npmInstallArgs, "--userconfig=" + userConfig,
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
