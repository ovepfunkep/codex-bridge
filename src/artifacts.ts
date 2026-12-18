import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { publishFile } from "./file-publication.js";
import { basename, extname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

export async function buildArtifacts(projectId: string, copy?: { path: string; checksum: string }) {
  const { BridgeError, pickProject, samePath, workspaceExportRoot } = await import("./projects.js");
  const project = await pickProject(projectId, []);
  const paths = project.buildArtifacts;
  if (copy && (!paths.includes(copy.path) || !project.allowTasks)) throw new BridgeError("Artifact copy is outside local policy.");
  const artifacts = [];
  for (const path of copy ? [copy.path] : paths) {
    const target = join(project.root, path);
    if (![".apk", ".zip", ".html", ".xml", ".json", ".txt", ".log"].includes(extname(path).toLowerCase())) {
      throw new BridgeError("Artifact type is outside local policy.");
    }
    const before = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!before) {
      if (copy) throw new BridgeError("Artifact is not present.");
      artifacts.push({ path, availability: "missing" });
      continue;
    }
    if (!before.isFile() || before.nlink !== 1 || before.size > 512 * 1024 * 1024 || !samePath(await realpath(target), target)) {
      throw new BridgeError("Artifact is linked, oversized or outside its configured location.");
    }
    const source = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await source.stat();
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 || stat.size !== before.size) {
        throw new BridgeError("Artifact changed while opening.");
      }
      async function capture(output?: FileHandle) {
        const sha = createHash("sha256");
        let received = 0;
        if (stat.size) {
          for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 })) {
            sha.update(chunk);
            received += chunk.length;
            if (output) await output.writeFile(chunk);
          }
        }
        const after = await source.stat(), current = await lstat(target);
        if (received !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1 ||
          current.dev !== stat.dev || current.ino !== stat.ino || !samePath(await realpath(target), target)) {
          throw new BridgeError("Artifact changed during access.");
        }
        return sha.digest("hex");
      }
      let checksum: string, exportedFile: string | undefined;
      if (copy) {
        const root = await workspaceExportRoot();
        checksum = copy.checksum;
        exportedFile = "artifact-" + checksum.slice(0, 16) + "-" + basename(path);
        await publishFile(join(root, exportedFile), async output => {
          if (await capture(output) !== checksum) throw new BridgeError("Artifact checksum changed.");
        }, checksum, { authorize: async () => {
          const current = await pickProject(projectId, []);
          if (!current.allowTasks || !current.buildArtifacts.includes(path)
            || !samePath(current.root, project.root) || !samePath(await workspaceExportRoot(), root)) throw new BridgeError("Artifact policy changed.");
        } }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") throw new BridgeError("An export with this name already exists.");
          throw error;
        });
      } else checksum = await capture();
      artifacts.push({ path, availability: "present", bytes: stat.size, checksum,
        createdAt: stat.birthtime.toISOString(), modifiedAt: stat.mtime.toISOString(), sourceRevision: null, exportedFile });
    } finally {
      await source.close();
    }
  }
  return { projectId, artifacts, revisionEvidence: "not_recorded_by_external_build" };
}

export const maintenanceDigest = /^[a-f0-9]{64}$/;
export const maintenanceVersion = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-rc\.\d{1,8})?$/;
export const maintenanceRun = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type MaintenanceInput = { buildRunId: string; receiptSha256: string; bridgeVersion: string };
type MaintenanceOptions = { inbox: string; state: string; installed: string;
  project: { root: string; checks: { id: string; recipe?: string }[] } };

export class MaintenanceError extends Error {}

async function maintenanceFile(path: string, limit: number, optional = false) {
  const entry = await lstat(path).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entry && optional) return;
  if (!entry?.isFile() || entry.nlink !== 1 || entry.size > limit || relative(path, await realpath(path))) {
    throw new MaintenanceError("Maintenance evidence must be a bounded physical file.");
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await file.stat();
    if (before.ino !== entry.ino || before.dev !== entry.dev || before.nlink !== 1 || before.size !== entry.size) {
      throw new MaintenanceError("Maintenance evidence changed while opening.");
    }
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new MaintenanceError("Maintenance evidence changed during access.");
      offset += bytesRead;
    }
    const after = await file.stat();
    const current = await lstat(path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.nlink !== 1 ||
        current.ino !== before.ino || current.dev !== before.dev || relative(path, await realpath(path))) {
      throw new MaintenanceError("Maintenance evidence changed during access.");
    }
    return bytes;
  } finally { await file.close(); }
}

function parseMaintenance(bytes: Buffer, schema: Record<string, RegExp>): Record<string, string> {
  const value = JSON.parse(bytes.toString("utf8"));
  if (!value || Array.isArray(value) || typeof value !== "object" || Object.keys(value).length !== Object.keys(schema).length ||
      Object.entries(schema).some(([key, pattern]) => typeof value[key] !== "string" || !pattern.test(value[key]))) {
    throw new MaintenanceError("Invalid maintenance record.");
  }
  return value;
}

const requestSchema = { buildRunId: maintenanceRun, receiptSha256: maintenanceDigest, bridgeVersion: maintenanceVersion };
const requestPath = (inbox: string, id: string) => join(inbox, "requests", id + ".json");

export async function maintenanceStatus(inbox: string, id: string) {
  if (!maintenanceDigest.test(id)) throw new MaintenanceError("Invalid maintenance request ID.");
  const request = await maintenanceFile(requestPath(inbox, id), 4096, true);
  if (!request) return { requestId: id, state: "unknown" };
  const { bridgeVersion, receiptSha256, buildRunId } = parseMaintenance(request, requestSchema);
  const parseOutcome = (bytes: Buffer) => parseMaintenance(bytes,
    { state: /^(?:starting|activated|rolled_back|review_required)$/, health: /^(?:ready|not_requested|unconfirmed)$/ });
  const outcome = await maintenanceFile(join(inbox, "results", id + ".rollback.json"), 4096, true) ??
    await maintenanceFile(join(inbox, "results", id + ".result.json"), 4096, true) ??
    await maintenanceFile(join(inbox, "results", id + ".started.json"), 4096, true);
  return { requestId: id, bridgeVersion, receiptSha256, buildRunId, ...(outcome ? parseOutcome(outcome) : { state: "pending" }) };
}

async function openMaintenanceDb(state: string, name: string) {
  const path = join(state, name);
  const entry = await lstat(path).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1 || relative(path, await realpath(path))) {
    throw new MaintenanceError("Maintenance requires a physical operation store.");
  }
  return new DatabaseSync(path, { readOnly: true, timeout: 1000 });
}

async function maintenanceChecks(options: MaintenanceOptions, approval: Record<string, string>, bundleSha256: string) {
  const tasks = await openMaintenanceDb(options.state, "tasks.sqlite");
  try {
    if (tasks?.prepare("SELECT 1 FROM tasks WHERE state IN ('running','cancelling') LIMIT 1").get()) {
      throw new MaintenanceError("Active or unreconciled Bridge operations prevent maintenance.");
    }
  } finally { tasks?.close(); }
  const checks = await openMaintenanceDb(options.state, "engineering.sqlite");
  if (!checks) throw new MaintenanceError("Registered maintenance check receipts are unavailable.");
  try {
    return maintenanceCheckRows(checks, options.project, approval, bundleSha256);
  } finally { checks.close(); }
}

function maintenanceCheckRows(db: DatabaseSync, project: MaintenanceOptions["project"], approval: Record<string, string>, bundleSha256: string) {
  if (db.prepare(`SELECT 1 FROM check_runs WHERE state IN ('queued','queued_v2','running')
    OR json_extract(result,'$.cleanupPending')=1 OR json_extract(result,'$.recoveryPending')=1
    OR json_extract(result,'$.workerClosed')=0 OR json_extract(result,'$.containerCleanupConfirmed')=0 LIMIT 1`).get() ||
      db.prepare("SELECT 1 FROM direct_reservations LIMIT 1").get()) {
    throw new MaintenanceError("Active or unreconciled Bridge operations prevent maintenance.");
  }
  let source: string | undefined;
  let artifactBytes = 0;
  for (const [id, recipe] of [[approval.buildRunId, "bridge-build"], [approval.coreRunId, "bridge-tests-core"],
    [approval.regressionRunId, "bridge-tests"]]) {
    const row = db.prepare("SELECT workspace,state,spec,result FROM check_runs WHERE id=? AND project='codex-bridge' AND root=?")
      .get(id, project.root);
    if (!row || row.state !== "completed") throw new MaintenanceError("A required registered check did not succeed.");
    const spec = JSON.parse(String(row.spec));
    const result = JSON.parse(String(row.result));
    const revision = JSON.stringify([row.workspace, spec.revision, spec.head]);
    if (spec.recipe !== recipe || !project.checks.some(check => check.id === spec.checkId && check.recipe === recipe) ||
        !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(spec.head ?? "") || (source !== undefined && source !== revision) ||
        spec.executionMode === "direct" || spec.backend !== "app-server" || spec.taskId ||
        result?.exitCode !== 0 || result.sourceChanged !== false || result.workerClosed !== true ||
        result.checkedSourceHash !== approval.checkedSourceHash) {
      throw new MaintenanceError("Registered maintenance receipts do not match the approved source and revision.");
    }
    source = revision;
    if (recipe === "bridge-build") {
      const artifact = result.artifacts?.find((entry: { name: string }) => entry.name === "codex-bridge.mjs");
      if (artifact?.checksum !== bundleSha256 || artifact.sourceHash !== approval.checkedSourceHash || artifact.head !== spec.head ||
          !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || artifact.bytes > 64 * 1024 * 1024) {
        throw new MaintenanceError("The candidate receipt does not match the registered build artifact.");
      }
      artifactBytes = artifact.bytes;
    }
  }
  return artifactBytes;
}

export async function requestMaintenance(options: MaintenanceOptions, input: MaintenanceInput) {
  const bytes = Buffer.from(JSON.stringify(input));
  parseMaintenance(bytes, requestSchema);
  const approvalPath = join(options.inbox, "approval.json");
  const approvalBytes = await maintenanceFile(approvalPath, 4096, true);
  if (!approvalBytes) throw new MaintenanceError("Owner maintenance approval is unavailable.");
  const approval = parseMaintenance(approvalBytes, { ...requestSchema, coreRunId: maintenanceRun, regressionRunId: maintenanceRun,
    sourceSha256: maintenanceDigest, checkedSourceHash: maintenanceDigest });
  if (Object.entries(input).some(([key, value]) => approval[key] !== value)) {
    throw new MaintenanceError("The request does not match the owner's approved candidate.");
  }
  const id = sha(approvalBytes);
  const readStatus = async () => {
    const status = await maintenanceStatus(options.inbox, id);
    if (status.state !== "unknown" &&
        (!("buildRunId" in status) || status.buildRunId !== input.buildRunId || status.receiptSha256 !== input.receiptSha256 || status.bridgeVersion !== input.bridgeVersion)) {
      throw new MaintenanceError("The stored request differs from the approval.");
    }
    return status;
  };
  const status = await readStatus();
  if (status.state !== "unknown") return status;
  const receiptPath = join(options.inbox, "candidate", "candidate.json");
  const receipt = await maintenanceFile(receiptPath, 4096);
  if (!receipt || sha(receipt) !== input.receiptSha256) throw new MaintenanceError("The candidate receipt changed.");
  const candidate = parseMaintenance(receipt, { format: /^codex-bridge-bundle-candidate-v1$/, bridgeVersion: maintenanceVersion,
    sourceSha256: maintenanceDigest, baseBundleSha256: maintenanceDigest, bundleSha256: maintenanceDigest, addonSha256: maintenanceDigest });
  if (candidate.sourceSha256 !== approval.sourceSha256 || candidate.bridgeVersion !== input.bridgeVersion ||
      candidate.bundleSha256 === candidate.baseBundleSha256) throw new MaintenanceError("The candidate receipt does not match the approval.");
  const max = 64 * 1024 * 1024;
  const matches = async (path: string, expected: string, size?: number) => {
    const contents = await maintenanceFile(path, size ?? max);
    return !!contents && (size === undefined || contents.length === size) && sha(contents) === expected;
  };
  const verify = async () => {
    const size = await maintenanceChecks(options, approval, candidate.bundleSha256);
    if (!await matches(join(options.state, "build-checks", input.buildRunId, "artifacts", "codex-bridge.mjs"), candidate.bundleSha256, size) ||
        !await matches(join(options.installed, "index.mjs"), candidate.baseBundleSha256) ||
        !await matches(join(options.installed, "windows-job-host.node"), candidate.addonSha256) ||
        !await matches(approvalPath, id, approvalBytes.length) ||
        !await matches(receiptPath, input.receiptSha256, receipt.length)) {
      throw new MaintenanceError("The installed base, candidate, or approval changed.");
    }
  };
  try {
    await publishFile(requestPath(options.inbox, id), bytes, sha(bytes), { authorize: verify });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stored = await readStatus();
  if (stored.state === "unknown") throw new MaintenanceError("The published request is missing.");
  return stored;
}
