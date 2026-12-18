import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { buildSnapshot } from "./snapshot-build.mjs";

const [receiptPath, deployedBundlePath] = process.argv.slice(2);
if (!receiptPath || !deployedBundlePath) {
  throw new Error("Usage: node checks/verify-release-source.mjs <reviewed release receipt> <deployed dist/index.mjs>");
}
const sha256 = value => createHash("sha256").update(value).digest("hex");
const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
const repository = await realpath(join(import.meta.dirname, ".."));
const manifestPath = "plugins/codex-bridge/plugin.json";
const manifest = JSON.parse(await readFile(join(repository, manifestPath), "utf8"));
const deployed = await realpath(deployedBundlePath);
const deployedManifest = JSON.parse(await readFile(join(dirname(deployed), "..", "plugin.json"), "utf8"));
if (manifest.version !== receipt.version || deployedManifest.version !== receipt.version) {
  throw new Error("The release source, receipt, and deployed plugin versions differ.");
}
if (basename(deployed) !== "index.mjs" ||
    sha256(await readFile(deployed)) !== receipt.bundleSha256 ||
    sha256(await readFile(join(dirname(deployed), "windows-job-host.node"))) !== receipt.addonSha256) {
  throw new Error("The deployed binaries differ from the accepted release.");
}
for (const [path, expected] of Object.entries(receipt.sourceFiles)) {
  const full = resolve(repository, path);
  const local = relative(repository, full);
  if (!local || local.startsWith(".." + sep) || local === ".." ||
      full.toLowerCase() !== (await realpath(full)).toLowerCase() ||
      sha256(await readFile(full)) !== expected) {
    throw new Error("Development source differs from the accepted release: " + path);
  }
}
const { outputFiles } = await buildSnapshot(["src/index.ts"], {
  define: { __filename: "import.meta.filename", __dirname: "import.meta.dirname",
    BRIDGE_WINDOWS_JOB_ADDON_SHA256: JSON.stringify(receipt.addonSha256) },
  banner: { js: "import { createRequire as createBridgeBundleRequire } from 'node:module'; const require=createBridgeBundleRequire(import.meta.url);" },
  outfile: "plugins/codex-bridge/dist/index.mjs",
  write: false,
});
const windowsRoot = repository.replaceAll("/", "\\");
const canonical = Buffer.from(outputFiles[0].contents).toString("utf8")
  .replaceAll(windowsRoot.replaceAll("\\", "\\\\"), "<source>")
  .replaceAll(windowsRoot, "<source>")
  .replaceAll(repository.replaceAll("\\", "/"), "<source>");
if (sha256(canonical) !== receipt.relocatedBundleSha256) {
  throw new Error("Rebuilding the developer source did not reproduce the accepted bundle.");
}
console.log(JSON.stringify({version:receipt.version,sourceFiles:Object.keys(receipt.sourceFiles).length,
  installedBundleSha256:receipt.bundleSha256,relocatedRebuildMatches:true}));
