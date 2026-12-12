import { isProjectReadOnlyRoot, overlapsReadOnlyRoot } from "./projects.js";
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { publishFile } from "./file-publication.js";
import { dirname, join } from "node:path";
import { z } from "zod";
import { canReserve, database, healthyOwner, transaction } from "./engineering.js";
import { gitCommand, requireGitWrite } from "./git-workflow.js";
import { archivedFiles } from "./project-archive.js";
import { absent, approvedStructuralFile, binaryAllowed, listTree, readExactFile, sha, structuralTextAllowed } from "./structural-files.js";
import { BridgeError, buildRecipe, checkedDirectory, checkedRoot, configPath, isArchivedPath, pickProject,
  projectId, relativePath, requireSafeText, safePath, samePath, stateRoot, taskId, validateConfigurationWithSdkRegistry, type Project } from "./projects.js";

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const pair = { source: relativePath, destination: relativePath };
const archived = { archiveId: taskId, archiveSha256: checksum };
const localChecks = z.array(z.strictObject({ id: projectId, recipe: buildRecipe, instructions: z.string().trim().min(1).max(500),
  timeoutSeconds: z.number().int().min(1).max(604800).nullable().optional() })).max(20);
export const structureRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("copy_binary"), ...pair }),
  z.strictObject({ kind: z.literal("move_binary"), ...pair }),
  z.strictObject({ kind: z.literal("rename_tree"), ...pair, ...archived }),
  z.strictObject({ kind: z.literal("remove_tree"), source: relativePath, ...archived }),
  z.strictObject({ kind: z.literal("write_workflow"), path: relativePath, expectedSha256: checksum.nullable(), content: z.string().max(128 * 1024) }),
  z.strictObject({ kind: z.literal("update_project_policy"), archivedPaths: z.array(relativePath).max(64).optional(),
    binaryResources: z.array(relativePath).max(256).optional(), structuralTextFiles: z.array(relativePath).max(256).optional(), workflowWriteFiles: z.array(relativePath).max(32).optional(),
    localChecks: localChecks.optional() }),
]);
type Request = z.output<typeof structureRequest>;
type Entry = { path: string; sha256: string; bytes: number };
type Plan = { request: Request; head: string; index: string; entries: Entry[]; directories?: string[]; beforeSha256?: string | null; afterSha256?: string };
type Record = { id: string; project: string; root: string; checksum: string; plan: string; state: string;
  pid: number | null; created: number; result: string | null };
const lifetime = 30 * 60_000;

function row(id: string) {
  const value = database().prepare("SELECT * FROM structural_operations WHERE id=?").get(id) as Record | undefined;
  if (!value) throw new BridgeError("Unknown structural operation.");
  return value;
}

function changeState(id: string, state: string, pid: number | null, result?: { authorization: "local_owner" | "local_project_policy"; verified?: boolean; reason?: string; afterSha256?: string }) {
  database().prepare("UPDATE structural_operations SET state=?,pid=?,result=? WHERE id=?")
    .run(state, pid, result ? JSON.stringify(result) : null, id);
  database().prepare("INSERT INTO structural_events(operation,state,created,authorization) VALUES(?,?,?,?)")
    .run(id, state, Date.now(), result?.authorization ?? null);
}

async function checkout(project: Project, head: string) {
  const { metadata } = await requireGitWrite(project, head);
  if (!await absent(join(metadata, "index.lock"))) throw new BridgeError("Git index is locked.");
  const index = await readExactFile(metadata, "index", 16 * 1024 * 1024);
  const unmerged = await gitCommand(project, ["ls-files", "--unmerged", "-z"]);
  if (unmerged.stdout) throw new BridgeError("Resolve the unmerged index before applying a structural operation.");
  return sha(index);
}

async function destination(project: Project, path: string) {
  safePath(path);
  const parent = path.split("/").slice(0, -1).join("/");
  if (parent) await checkedDirectory(project.root, parent);
  const absolute = join(project.root, path);
  if (!await absent(absolute)) throw new BridgeError("Destination already exists: " + path);
  return absolute;
}

async function configChange(projectId: string, request: Extract<Request, { kind: "update_project_policy" }>) {
  const original = await readExactFile(await checkedRoot(dirname(configPath)), configPath.split(/[\\/]/).at(-1)!, 128 * 1024);
  const document = JSON.parse(original.toString("utf8").replace(/^\uFEFF/, ""));
  const project = document.projects.find((item: { id: string }) => item.id === projectId);
  if (!project?.directEngineering) throw new BridgeError("No matching locally configured engineering policy.");
  if (request.archivedPaths !== undefined) project.archivedPaths = request.archivedPaths;
  if (request.binaryResources !== undefined) project.binaryResources = request.binaryResources;
  if (request.structuralTextFiles !== undefined) project.structuralTextFiles = request.structuralTextFiles;
  if (request.workflowWriteFiles !== undefined) project.workflowWriteFiles = request.workflowWriteFiles;
  if (request.localChecks !== undefined) {
    for (const item of request.localChecks) requireSafeText(item.instructions, "check-instructions.txt", 2048);
    const ids = new Set(request.localChecks.map(item => item.id));
    if (ids.size !== request.localChecks.length) throw new BridgeError("Duplicate check IDs.");
    for (const nodes of Object.values(project.directEngineering.checkProfiles ?? {}) as { checkId: string }[][]) {
      if (nodes.some(node => !ids.has(node.checkId))) throw new BridgeError("An existing check profile references a removed check.");
    }
    project.directEngineering.localChecks = request.localChecks;
  }
  await validateConfigurationWithSdkRegistry(document);
  const next = Buffer.from(JSON.stringify(document, null, 2) + "\n");
  if (next.length > 128 * 1024) throw new BridgeError("Updated project policy exceeds the local configuration limit.");
  return { original, next };
}

function requireStructurePolicy(project: Project, request: Request, entries: Entry[] = []) {
  const engineering = project.directEngineering;
  if (!project.trustedDeveloper || !project.allowTasks || !engineering) throw new BridgeError("Structural operations require Trusted Developer.");
  if (request.kind === "write_workflow") {
    const path = safePath(request.path);
    if (!project.workflowWriteFiles.includes(path) || isArchivedPath(project, path) || isProjectReadOnlyRoot(project, path)) {
      throw new BridgeError("Workflow is outside the owner-approved protected file list.");
    }
    if (request.expectedSha256 === null && !engineering.allowCreate) throw new BridgeError("Workflow creation is not permitted.");
  } else if (request.kind === "copy_binary" || request.kind === "move_binary") {
    if (!engineering.allowCreate || (request.kind === "move_binary" && !engineering.allowDelete) ||
        !binaryAllowed(project, request.source, request.kind === "move_binary") ||
        !binaryAllowed(project, request.destination, true) ||
        request.source.split(".").at(-1)?.toLowerCase() !== request.destination.split(".").at(-1)?.toLowerCase()) {
      throw new BridgeError("Binary source and destination need explicit local approval, matching file types and the applicable write permissions.");
    }
  } else if (request.kind === "rename_tree" || request.kind === "remove_tree") {
    if (!engineering.allowDelete || (request.kind === "rename_tree" && !engineering.allowCreate) ||
        isArchivedPath(project, request.source) || overlapsReadOnlyRoot(project, request.source) ||
        (request.kind === "rename_tree" && (isArchivedPath(project, request.destination) || overlapsReadOnlyRoot(project, request.destination)))) {
      throw new BridgeError("Tree operations require local creation or deletion permission.");
    }
    for (const { path } of entries) {
      if (!(structuralTextAllowed(project, path, true) || binaryAllowed(project, path, true))) {
        throw new BridgeError("Source is outside the tree write policy: " + path);
      }
      if (request.kind === "rename_tree") {
        const moved = safePath(request.destination + path.slice(request.source.length));
        if (!(structuralTextAllowed(project, moved, true) || binaryAllowed(project, moved, true))) {
          throw new BridgeError("Destination is outside the tree write policy: " + moved);
        }
      }
    }
  }
}

function structuralAuthorization(request: Request, expectedHead?: string) {
  if (expectedHead === undefined) return "local_owner";
  if (request.kind === "update_project_policy") throw new BridgeError("Changes to project policy require the local owner.");
  return "local_project_policy";
}

async function capture(project: Project, head: string, request: Request) {
  requireStructurePolicy(project, request);
  const plan: Plan = { request, head, index: await checkout(project, head), entries: [] };
  let next: Buffer | undefined;
  const add = (path: string, bytes: Buffer) => plan.entries.push({ path, sha256: sha(bytes), bytes: bytes.length });
  if (request.kind === "update_project_policy") {
    const { original, next: updated } = await configChange(project.id, request);
    plan.beforeSha256 = sha(original);
    next = updated;
  } else if (request.kind === "write_workflow") {
    const path = safePath(request.path);
    await checkedRoot(join(project.root, ".github", "workflows"));
    const current = await absent(join(project.root, path)) ? null : await readExactFile(project.root, path, 128 * 1024);
    plan.beforeSha256 = current && sha(current);
    if (plan.beforeSha256 !== request.expectedSha256) {
      throw new BridgeError("Current workflow SHA-256 or creation policy does not match.");
    }
    requireSafeText(request.content, path, 128 * 1024, project);
    next = Buffer.from(request.content);
  } else if (request.kind === "copy_binary" || request.kind === "move_binary") {
    await destination(project, request.destination);
    next = await approvedStructuralFile(project, request.source, request.kind === "move_binary");
    add(request.source, next);
  } else {
    if (request.kind === "rename_tree") {
      if (request.destination.toLowerCase().startsWith(request.source.toLowerCase() + "/")) throw new BridgeError("Destination is inside the source tree.");
      await destination(project, request.destination);
    }
    const { files, directories } = await listTree(project.root, request.source);
    if (!files.length) throw new BridgeError("Select a nonempty archived tree.");
    plan.directories = directories;
    const archive = await archivedFiles(request.archiveId, request.archiveSha256, project.id);
    for (const path of files) {
      const bytes = await approvedStructuralFile(project, path, true);
      if (!archive.files.get(path)?.equals(bytes)) throw new BridgeError("The verified archive does not cover the current bytes of " + path);
      add(path, bytes);
    }
  }
  requireStructurePolicy(project, request, plan.entries);
  if (next) plan.afterSha256 = sha(next);
  if (await checkout(project, head) !== plan.index) throw new BridgeError("Git index changed while preparing the operation.");
  return { plan, next };
}

export async function previewStructure(projectId: string, expectedHead: string, request: Request) {
  const project = await pickProject(projectId, []);
  const { plan } = await capture(project, expectedHead, request);
  const raw = JSON.stringify(plan);
  const id = randomUUID(), checksum = sha(raw), created = Date.now();
  const state = request.kind === "update_project_policy" ? "requires_local_owner" : "ready";
  transaction(() => {
    database().prepare("DELETE FROM structural_operations WHERE state IN ('ready','requires_local_owner') AND created<?").run(created - lifetime);
    database().prepare("INSERT INTO structural_operations VALUES(?,?,?,?,?,?,NULL,?,NULL)")
      .run(id, project.id, project.root, checksum, raw, state, created);
    database().prepare("INSERT INTO structural_events(operation,state,created) VALUES(?,?,?)").run(id, state, created);
  });
  return { operationId: id, projectId, checksum, state, expectedHead, indexSha256: plan.index,
    entries: plan.entries, beforeSha256: plan.beforeSha256, afterSha256: plan.afterSha256, request };
}

function storedPath(id: string) {
  return join(stateRoot, "structural-files", id);
}

async function safekeeping(id: string) {
  const parent = join(stateRoot, "structural-files");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkedRoot(parent);
  const folder = storedPath(id);
  await mkdir(folder, { mode: 0o700 });
  return folder;
}

async function assertTree(path: string, original: string, plan: Plan) {
  const { files, directories } = await listTree(await checkedRoot(dirname(path)), path.split(/[\\/]/).at(-1)!);
  const first = directories[0];
  if (files.length !== plan.entries.length || JSON.stringify(directories.map(dir => original + dir.slice(first.length))) !== JSON.stringify(plan.directories)) {
    throw new BridgeError("The tree differs from the verified receipt.");
  }
  const expected = new Map(plan.entries.map(file => [file.path, file.sha256]));
  for (const file of files) {
    if (sha(await readExactFile(dirname(path), file, 4 * 1024 * 1024)) !== expected.get(original + file.slice(first.length))) {
      throw new BridgeError("A file in the tree differs from the verified receipt.");
    }
  }
}

async function swapPolicy(expected: string, value: Buffer, id: string, recover = false) {
  const lock = configPath + ".bridge.lock";
  if (recover && !await absent(lock)) {
    const parent = await checkedRoot(dirname(lock));
    const name = lock.split(/[\\/]/).at(-1)!;
    const bytes = await readExactFile(parent, name, 2048);
    const marker: { id?: string; pid?: number } = JSON.parse(bytes.toString("utf8"));
    if (marker.id === id && Number.isSafeInteger(marker.pid) && marker.pid! > 0 && !healthyOwner(marker.pid!) &&
        bytes.equals(await readExactFile(parent, name, 2048))) await unlink(lock);
  }
  const held = await open(lock, "wx", 0o600).catch(() => { throw new BridgeError("The local project policy is locked."); });
  const candidate = configPath + ".bridge-" + id + "-" + randomUUID() + ".tmp";
  try {
    await held.writeFile(JSON.stringify({ id, pid: process.pid }));
    await held.sync();
    const now = await readExactFile(await checkedRoot(dirname(configPath)), configPath.split(/[\\/]/).at(-1)!, 128 * 1024);
    if (sha(now) !== expected) throw new BridgeError("The local configuration changed.");
    await writeFile(candidate, value, { flag: "wx", mode: 0o600 });
    try { await rename(candidate, configPath); } finally { await unlink(candidate).catch(() => {}); }
  } finally { await held.close(); await unlink(lock); }
}

async function moveDirectory(source: string, target: string) {
  if (process.platform !== "win32") throw new BridgeError("Non-overwriting directory moves are currently supported on Windows only.");
  if (!await absent(target)) throw new BridgeError("Directory destination is occupied.");
  await rename(source, target);
}

export async function applyStructure(id: string, checksum: string, expectedHead?: string) {
  const record = row(id);
  if (record.checksum !== checksum || !["ready", "requires_local_owner"].includes(record.state) || Date.now() >= record.created + lifetime) {
    throw new BridgeError("Structural preview is stale, consumed, or does not match.");
  }
  const original = JSON.parse(record.plan) as Plan;
  const request = original.request;
  const authorization = structuralAuthorization(request, expectedHead);
  if (expectedHead !== undefined && expectedHead !== original.head) throw new BridgeError("HEAD does not match the structural preview.");
  const project = await pickProject(record.project, []);
  if (!samePath(project.root, record.root)) throw new BridgeError("The project root changed.");
  const { plan, next } = await capture(project, original.head, request);
  if (sha(JSON.stringify(plan)) !== checksum) throw new BridgeError("Files, HEAD, index or policy changed after preview.");
  transaction(() => {
    if (row(id).state !== record.state) throw new BridgeError("Owner request already consumed.");
    canReserve(project.root);
    changeState(id, "applying", process.pid, { authorization });
  });
  let mutated = false;
  try {
    const scratch = await safekeeping(id);
    const backup = join(scratch, "original");
    const currentProject = await pickProject(record.project, []);
    if (!samePath(currentProject.root, record.root)) throw new BridgeError("The project root changed.");
    const verified = await capture(currentProject, original.head, request);
    if (sha(JSON.stringify(verified.plan)) !== checksum) throw new BridgeError("Structural inputs changed before execution.");
    if (request.kind === "update_project_policy") {
      const configured = await configChange(project.id, request);
      await writeFile(backup, configured.original, { flag: "wx", mode: 0o600 });
      if (sha(configured.original) !== plan.beforeSha256 || sha(configured.next) !== plan.afterSha256) throw new BridgeError("Local configuration changed.");
      mutated = true;
      await swapPolicy(plan.beforeSha256!, configured.next, id);
    } else if (request.kind === "write_workflow") {
      const path = join(project.root, request.path);
      if (plan.beforeSha256 !== null) {
        mutated = true;
        await rename(path, backup);
        if (sha(await readExactFile(scratch, "original", 128 * 1024)) !== plan.beforeSha256) throw new BridgeError("Workflow changed during transfer; original retained for recovery.");
      }
      mutated = true;
      await publishFile(path, next!, plan.afterSha256!);
      if (sha(await readExactFile(project.root, request.path, 128 * 1024)) !== plan.afterSha256) throw new BridgeError("Workflow verification failed.");
    } else if (request.kind === "copy_binary" || request.kind === "move_binary") {
      const target = await destination(project, request.destination);
      if (request.kind === "move_binary") {
        mutated = true;
        await rename(join(project.root, request.source), backup);
        if (sha(await readExactFile(scratch, "original", 4 * 1024 * 1024)) !== plan.afterSha256) throw new BridgeError("Source changed during transfer; original retained for recovery.");
      }
      mutated = true;
      await publishFile(target, next!, plan.afterSha256!);
      if (sha(await readExactFile(project.root, request.destination, 4 * 1024 * 1024)) !== plan.afterSha256) throw new BridgeError("Destination verification failed.");
    } else {
      mutated = true;
      await moveDirectory(join(project.root, request.source), backup);
      await assertTree(backup, request.source, plan);
      if (request.kind === "rename_tree") {
        const target = await destination(project, request.destination);
        await moveDirectory(backup, target);
        await assertTree(target, request.source, plan);
      }
    }
    if (await checkout(project, original.head) !== plan.index) throw new BridgeError("Git index changed during execution.");
    transaction(() => changeState(id, "applied", null, { authorization, verified: true, afterSha256: plan.afterSha256 }));
  } catch (error) {
    transaction(() => changeState(id, mutated ? "recovery_required" : "blocked", null,
      { authorization, reason: error instanceof BridgeError ? error.message : "The structural operation could not complete." }));
  }
  return structureStatus(id);
}

export async function structureStatus(id: string) {
  const record = row(id);
  const project = await pickProject(record.project, []);
  if (!samePath(project.root, record.root)) throw new BridgeError("The project root changed.");
  const plan = JSON.parse(record.plan) as Plan;
  const events = database().prepare("SELECT state,created,authorization FROM structural_events WHERE operation=? ORDER BY sequence").all(id);
  return { operationId: id, projectId: project.id, kind: plan.request.kind, expectedHead: plan.head, checksum: record.checksum,
    request: plan.request, beforeSha256: plan.beforeSha256, afterSha256: plan.afterSha256,
    state: ["applying", "recovering"].includes(record.state) && !healthyOwner(record.pid) ? "recovery_required" : record.state,
    result: record.result && JSON.parse(record.result), entries: plan.entries, events };
}

export async function recoverStructure(id: string, checksum: string, expectedHead?: string) {
  const record = row(id);
  if (record.checksum !== checksum || !["applied", "applying", "recovering", "recovery_required"].includes(record.state) ||
      healthyOwner(record.pid)) throw new BridgeError("This operation is not available for owner recovery.");
  const project = await pickProject(record.project, []);
  if (!project.trustedDeveloper || !project.allowTasks || !samePath(project.root, record.root)) throw new BridgeError("Structural permission or project root changed.");
  const plan = JSON.parse(record.plan) as Plan;
  const request = plan.request;
  const authorization = structuralAuthorization(request, expectedHead);
  if (request.kind === "rename_tree" || request.kind === "remove_tree") {
    if (overlapsReadOnlyRoot(project, request.source) ||
        (request.kind === "rename_tree" && overlapsReadOnlyRoot(project, request.destination)))
      throw new BridgeError("Recovery would mutate a read-only project tree.");
  } else if (request.kind !== "update_project_policy" &&
      (isProjectReadOnlyRoot(project, request.kind === "write_workflow" ? request.path : request.destination) ||
       (request.kind === "move_binary" && isProjectReadOnlyRoot(project, request.source)))) {
    throw new BridgeError("Recovery would mutate a read-only project path.");
  }
  if (expectedHead !== undefined && expectedHead !== plan.head) throw new BridgeError("HEAD does not match the structural preview.");
  if (expectedHead !== undefined) requireStructurePolicy(project, request, plan.entries);
  if (await checkout(project, plan.head) !== plan.index) throw new BridgeError("Git index changed since the structural preview.");
  const scratch = await checkedRoot(storedPath(id));
  const backup = join(scratch, "original");
  transaction(() => {
    const current = row(id);
    if (current.state !== record.state || healthyOwner(current.pid)) throw new BridgeError("Recovery state changed.");
    canReserve(project.root, id);
    changeState(id, "recovering", process.pid, { authorization });
  });
  try {
    if (expectedHead !== undefined) {
      const currentProject = await pickProject(record.project, []);
      if (!samePath(currentProject.root, record.root)) throw new BridgeError("The project root changed.");
      requireStructurePolicy(currentProject, request, plan.entries);
      if (await checkout(currentProject, plan.head) !== plan.index) throw new BridgeError("Git index changed before recovery.");
    }
    if (request.kind === "update_project_policy") {
      const current = await readExactFile(await checkedRoot(dirname(configPath)), configPath.split(/[\\/]/).at(-1)!, 128 * 1024);
      if (sha(current) !== plan.beforeSha256) {
        if (sha(current) !== plan.afterSha256) throw new BridgeError("Newer owner configuration changes block recovery.");
        const old = await readExactFile(scratch, "original", 128 * 1024);
        if (sha(old) !== plan.beforeSha256) throw new BridgeError("The original configuration backup changed.");
        await validateConfigurationWithSdkRegistry(JSON.parse(old.toString("utf8").replace(/^\uFEFF/, "")));
        await swapPolicy(plan.afterSha256!, old, id, true);
      }
    } else if (request.kind === "rename_tree" || request.kind === "remove_tree") {
      const original = join(project.root, request.source);
      if (!await absent(original)) {
        await assertTree(original, request.source, plan);
        if (!await absent(backup) || (request.kind === "rename_tree" && !await absent(join(project.root, request.destination)))) {
          throw new BridgeError("A duplicate or newer tree blocks recovery.");
        }
      } else {
        const target = await destination(project, request.source);
        const source = request.kind === "rename_tree" && await absent(backup) ? join(project.root, request.destination) : backup;
        await assertTree(source, request.source, plan);
        await moveDirectory(source, target);
        await assertTree(target, request.source, plan);
      }
    } else {
      const isWorkflow = request.kind === "write_workflow";
      const path = isWorkflow ? request.path : request.destination;
      const limit = isWorkflow ? 128 * 1024 : 4 * 1024 * 1024;
      if (isWorkflow) await checkedRoot(join(project.root, ".github", "workflows"));
      const absolute = join(project.root, path);
      const current = await absent(absolute) ? null : sha(await readExactFile(project.root, path, limit));
      const oldPath = isWorkflow && plan.beforeSha256 ? request.path : request.kind === "move_binary" ? request.source : undefined;
      const oldHash = isWorkflow ? plan.beforeSha256 : plan.afterSha256;
      if (oldPath && (!await absent(join(project.root, oldPath))) &&
          sha(await readExactFile(project.root, oldPath, limit)) === oldHash && (isWorkflow || current === null)) {
        transaction(() => changeState(id, "restored", null, { authorization, verified: true }));
        return structureStatus(id);
      }
      if (current !== null && current !== plan.afterSha256) throw new BridgeError("Newer destination changes block recovery.");
      if (oldPath && !isWorkflow && !await absent(join(project.root, oldPath))) throw new BridgeError("The original file path is occupied.");
      const old = oldPath ? await readExactFile(scratch, "original", limit) : null;
      if (old && sha(old) !== oldHash) throw new BridgeError("The original file backup changed.");
      if (current !== null) {
        const replaced = join(scratch, "rolled-back");
        if (!await absent(replaced)) throw new BridgeError("The recovery holding path is occupied.");
        await rename(absolute, replaced);
        if (sha(await readExactFile(scratch, "rolled-back", limit)) !== current) throw new BridgeError("Destination changed during recovery; bytes retained.");
      }
      if (old && oldPath) {
        const target = isWorkflow ? absolute : await destination(project, oldPath);
        await publishFile(target, old, oldHash!);
        if (sha(await readExactFile(project.root, oldPath, limit)) !== oldHash) throw new BridgeError("Recovered file verification failed.");
      }
    }
    transaction(() => changeState(id, "restored", null, { authorization, verified: true }));
  } catch (error) {
    transaction(() => changeState(id, "recovery_required", null,
      { authorization, reason: error instanceof BridgeError ? error.message : "The original bytes were kept for owner recovery." }));
  }
  return structureStatus(id);
}

export function structuralCommitReceipts(project: Project, head: string, ids?: string[]) {
  const match = database().prepare("SELECT id,root,plan FROM structural_operations WHERE project=? AND state='applied' AND json_extract(plan,'$.head')=? ORDER BY created,id")
    .all(project.id, head).filter(item => samePath(String(item.root), project.root) && (!ids || ids.includes(String(item.id))));
  if (ids && match.length !== ids.length) throw new BridgeError("A structural receipt is not applied on this project and HEAD.");
  const receipts = new Map<string, { before?: string; after: string | null }>();
  for (const item of match) {
    const plan = JSON.parse(String(item.plan)) as Plan;
    const action = plan.request;
    if (action.kind === "remove_tree" || action.kind === "rename_tree") {
      for (const entry of plan.entries) {
        receipts.set(entry.path, { before: entry.sha256, after: null });
        if (action.kind === "rename_tree") receipts.set(action.destination + entry.path.slice(action.source.length), { after: entry.sha256 });
      }
    } else if (action.kind === "move_binary" || action.kind === "copy_binary") {
      if (action.kind === "move_binary") receipts.set(action.source, { before: plan.afterSha256, after: null });
      receipts.set(action.destination, { after: plan.afterSha256! });
    } else if (action.kind === "write_workflow") {
      receipts.set(action.path, { before: plan.beforeSha256 ?? undefined, after: plan.afterSha256! });
    }
  }
  return receipts;
}
