import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSnapshot } from "./snapshot-build.mjs";

const output = "plugins/codex-bridge/dist/index.mjs";
const sha256 = value => createHash("sha256").update(value).digest("hex");
const pin = /^[a-f0-9]{64}$/;
const root = resolve(import.meta.dirname, "..");
const manifest = "plugins/codex-bridge/plugin.json";

async function sourceDigest() {
  const files = [manifest, "package.json", "pnpm-lock.yaml", "tsconfig.json", "checks/build-bridge.mjs", "checks/snapshot-build.mjs"];
  for (const entry of await readdir(join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error("Candidate source contains a linked or special file.");
    files.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
  }
  const entries = await Promise.all(files.sort().map(async path => {
    const full = join(root, path);
    if (await realpath(full) !== full || (await lstat(full)).nlink !== 1) throw new Error("Candidate source must be a physical snapshot.");
    return [path, sha256(await readFile(full))];
  }));
  return sha256(JSON.stringify(entries));
}

export async function writeMaintenanceCandidate(directory, candidate, receipt) {
  const target = resolve(directory);
  const local = relative(await realpath(root), target);
  if (!isAbsolute(directory) || directory !== target || !local ||
      (!isAbsolute(local) && !local.startsWith(".." + sep) && local !== "..") ||
      await realpath(dirname(target)) !== dirname(target)) {
    throw new Error("Use a fresh absolute candidate directory outside the source snapshot with a physical parent.");
  }
  if (![receipt.baseBundleSha256, receipt.addonSha256, receipt.sourceSha256].every(value => pin.test(value)) ||
      !/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(receipt.bridgeVersion) || sha256(candidate) === receipt.baseBundleSha256) {
    throw new Error("Candidate requires an exact installed base pin, native addon pin, source digest and version.");
  }
  const bytes = Buffer.from(JSON.stringify({
    format: "codex-bridge-bundle-candidate-v1", ...receipt, bundleSha256: sha256(candidate),
  }) + "\n");
  await mkdir(target, { mode: 0o700 });
  await writeFile(join(target, "index.mjs"), candidate, { flag: "wx", flush: true });
  await writeFile(join(target, "candidate.json"), bytes, { flag: "wx", flush: true });
  return { receiptSha256: sha256(bytes), bundleSha256: sha256(candidate) };
}

async function main(args) {
  const preparing = args[0] === "--prepare-candidate";
  if (preparing ? args.length !== 3 || !pin.test(args[2]) : args.length > 1 || (args.length === 1 && args[0] !== "--artifact"))
    throw new Error("Use --prepare-candidate <fresh absolute scratch directory> <base-bundle-sha256>.");
  const addon = process.env.CODEX_BRIDGE_PINNED_JOB_ADDON;
  const addonDigest = addon ? sha256(await readFile(addon)) : "";
  const expectedAddon = process.env.CODEX_BRIDGE_PINNED_JOB_ADDON_EXPECTED;
  if ((expectedAddon || preparing) && (!pin.test(expectedAddon ?? "") || expectedAddon !== addonDigest)) {
    throw new Error("The building Bridge received an unverified Windows Job adapter.");
  }
  const sourceSha256 = preparing ? await sourceDigest() : undefined;
  const built = await buildSnapshot(["src/index.ts"], {
    define: { __filename: "import.meta.filename", __dirname: "import.meta.dirname",
      BRIDGE_WINDOWS_JOB_ADDON_SHA256: JSON.stringify(addonDigest) },
    banner: { js: "import { createRequire as createBridgeBundleRequire } from 'node:module'; const require=createBridgeBundleRequire(import.meta.url);" },
    outfile: output, write: !preparing,
  });
  if (preparing) {
    const { version } = JSON.parse(await readFile(join(root, manifest), "utf8"));
    if (sourceSha256 !== await sourceDigest()) throw new Error("Candidate source changed during the build.");
    console.log(JSON.stringify(await writeMaintenanceCandidate(args[1], built.outputFiles[0].contents,
      { baseBundleSha256: args[2], addonSha256: addonDigest, sourceSha256, bridgeVersion: version })));
    return;
  }
  if (addon) await copyFile(addon, "plugins/codex-bridge/dist/windows-job-host.node");
  // Always produce the registered artifact, including when invoked without --artifact.
  await mkdir("bridge-runtime/result", { recursive: true });
  await copyFile(output, "bridge-runtime/result/codex-bridge.mjs");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv.slice(2));
