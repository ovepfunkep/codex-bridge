import { createHash } from "node:crypto";
import { BridgeError } from "./projects.js";

export const npmRegistry = "https://registry.npmjs.org";
export const npmInstallArgs = ["ci", "--ignore-scripts", "--include=dev", "--include=optional", "--include=peer",
  "--no-audit", "--no-fund", "--strict-ssl=true", "--fetch-retries=1", "--fetch-timeout=20000",
  "--legacy-peer-deps=false", "--install-strategy=hoisted", "--bin-links=true", "--registry=" + npmRegistry];

const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta",
  "engines", "os", "cpu", "libc", "overrides", "bundleDependencies", "bundledDependencies", "packageManager"];
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const rawDependencyLockHash = sha;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BridgeError("NPM_MANIFEST_INVALID: expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

function decode(bytes: Buffer | undefined) {
  if (!bytes || bytes.length > 4 * 1024 * 1024) throw new BridgeError("NPM_MANIFEST_MISSING: package.json and package-lock.json are required.");
  try { return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new BridgeError("NPM_MANIFEST_INVALID: invalid package JSON."); }
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + stable(record[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

function verifySpecs(entry: Record<string, unknown>, root = false) {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (entry[field] === undefined) continue;
    for (const spec of Object.values(object(entry[field]))) {
      if (typeof spec !== "string" || spec.length > 256 ||
          !/^(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?[0-9A-Za-z.^~*<>=|+\- ]+$/.test(spec)) {
        throw new BridgeError("NPM_SOURCE_FORBIDDEN: only registry versions, ranges and aliases are accepted.");
      }
    }
  }
  if (root && entry.overrides !== undefined) verifyOverrides(object(entry.overrides), 0);
}

function verifyOverrides(overrides: Record<string, unknown>, depth: number) {
  if (depth > 8) throw new BridgeError("NPM_MANIFEST_INVALID: overrides exceed the nesting limit.");
  for (const value of Object.values(overrides)) {
    if (typeof value !== "string") verifyOverrides(object(value), depth + 1);
    else if (!/^(?:\$[\w@/.-]+|(?:npm:(?:@[\w.-]+\/)?[\w.-]+@)?[0-9A-Za-z.^~*<>=|+\- ]+)$/.test(value)) {
      throw new BridgeError("NPM_SOURCE_FORBIDDEN: an override references a non-registry source.");
    }
  }
}

export function npmDependencyPlan(manifestBytes: Buffer | undefined, lockBytes: Buffer | undefined) {
  const manifest = decode(manifestBytes), original = decode(lockBytes);
  const packages = object(original.packages);
  const root = object(packages[""]);
  if (manifest.workspaces !== undefined || root.workspaces !== undefined || original.lockfileVersion !== 3 ||
      typeof manifest.name !== "string" || manifest.name !== original.name || manifest.name !== root.name ||
      !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(manifest.name) || Object.keys(packages).length > 5000) {
    throw new BridgeError("NPM_LOCK_POLICY: an npm v3 registry lock with one matching root package is required.");
  }
  if (manifest.packageManager !== undefined && (typeof manifest.packageManager !== "string" ||
      !/^npm@[0-9]+[.][0-9]+[.][0-9]+(?:[+]sha(?:256|512)[.][0-9a-f]+)?$/.test(manifest.packageManager))) {
    throw new BridgeError("NPM_LOCK_POLICY: the dependency policy supports npm.");
  }
  verifySpecs(manifest, true);
  verifySpecs(root, true);
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    if (stable(manifest[field] ?? {}) !== stable(root[field] ?? {})) {
      throw new BridgeError("NPM_LOCK_OUT_OF_SYNC: the manifest and lock root have different " + field + ".");
    }
  }
  const physicalPaths = new Set<string>();
  for (const [path, value] of Object.entries(packages)) {
    if (!path) continue;
    const physical = path.toLowerCase();
    if (physicalPaths.has(physical)) throw new BridgeError("NPM_LOCK_POLICY: dependency paths collide by case.");
    physicalPaths.add(physical);
    const entry = object(value);
    const validPath = /^(?:node_modules\/(?:@[\w.-]+\/)?[\w.-]+)(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(path) &&
      !path.split("/").some(part => part === "." || part === "..");
    if (!validPath || entry.link || entry.inBundle || typeof entry.version !== "string" ||
        typeof entry.resolved !== "string" || typeof entry.integrity !== "string" ||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) {
      throw new BridgeError("NPM_LOCK_POLICY: every dependency must have a pinned public tarball and SHA-512 integrity.");
    }
    let url: URL;
    try { url = new URL(entry.resolved); } catch { throw new BridgeError("NPM_SOURCE_FORBIDDEN: invalid tarball URL."); }
    if (url.origin !== npmRegistry || url.username || url.password || url.search || url.hash ||
        !/^\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(url.pathname)) {
      throw new BridgeError("NPM_SOURCE_FORBIDDEN: only public npm registry tarballs are allowed.");
    }
    verifySpecs(entry);
  }
  const installManifest = Object.fromEntries(fields.filter(field => manifest[field] !== undefined).map(field => [field, manifest[field]]));
  Object.assign(installManifest, { name: manifest.name, version: "0.0.0", private: true });
  const installLock = { ...original, version: "0.0.0", packages: { ...packages, "": { ...root, version: "0.0.0" } } };
  const manifestJson = stable(installManifest), lockJson = stable(installLock);
  const graph = sha(stable({ schema: 1, manifest: installManifest, lock: installLock, args: npmInstallArgs }));
  return { graph, manifestJson, lockJson, rawLock: sha(lockBytes!) };
}

export type NpmDependencyPlan = ReturnType<typeof npmDependencyPlan>;
export function dependencyFingerprint(plan: NpmDependencyPlan, runtime: string) {
  return sha(stable({ graph: plan.graph, runtime }));
}
