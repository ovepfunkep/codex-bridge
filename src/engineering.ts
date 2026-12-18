import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { publishFile } from "./file-publication.js";
import { copyFile, lstat, mkdir, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DatabaseSync } from "node:sqlite";
import { openEngineeringStore, storeTransaction } from "./operation-stores.js";
import { z } from "zod";
import { isCam05Recipe } from "./native-source.js";
import { privateJvmRecipe, privateReplayTimeoutSeconds } from "./jvm-replay.js";
import { gitRead, inventory } from "./context.js";
import { gitCommand, gitTarget, oidPattern, requireGitWrite } from "./git-workflow.js";
import { checkpointBlobLimit, readCheckpointBlob, type BlobRef } from "./checkpoint-blobs.js";
import { binaryAllowed, engineeringResourceAllowed, readExactFile, sha, validateFreedomMedia } from "./structural-files.js";
import { verifyEngineeringPaths, verifyIsolatedChange, verifyIsolatedOutputPaths, type IsolatedWritePlan } from "./isolated-dependencies.js";
import { allowsEngineeringFile, allowsEngineeringSnapshotFile, BridgeError, BridgeDiagnosticError, checkedDirectory, configuration, engineeringReadOnlyFile, isArchivedPath, isProjectReadOnlyFile, isProjectReadOnlyRoot, ordinaryEngineeringPath, pickProject, projectEngineeringEnabled, projectBudgets, projectFileLimit, readText, redact, requireSafeText, safePath, samePath, secretDiagnostics, stateRoot, workspaceExportRoot, workspaceFileOperationAllowed, workspaceWriteEnabled, writeFiles, type Project } from "./projects.js";

type Snapshot = [string, string | null][];
type Change = { path: string; content: string | null };
type Workspace = { id: string; project: string; root: string; revision: number; created: number; updated: number; closed: number | null; head: string | null };
type Patch = { id: string; workspace: string; revision: number; payload: string; checksum: string; expires: number; approved: number | null; applied: number | null };
type ResourceChange = { path: string; before: BlobRef | null; after: BlobRef | null };
type PatchInput = { description: string; reason: string; changes: Change[]; resources?: ResourceChange[]; sourceTaskId?: string; projectHead?: string;
  isolatedWritePlan?: IsolatedWritePlan };
const maxPreview = 96 * 1024;
const policyAuthorization = ["local", "project", "policy"].join("_");
const expiresIn = 30 * 60_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const lines = (value: string) => value ? value.replace(/\r?\n$/, "").split(/\r?\n/) : [];
let db: DatabaseSync;

export function database() {
  if (db) return db;
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  return db = openEngineeringStore(join(stateRoot, "engineering.sqlite"));
}

export function transaction<T>(operation: () => T): T {
  return storeTransaction(database(), operation);
}

function audit(workspace: string, revision: number, event: string, reference: string | null = null, checksum: string | null = null) {
  database().prepare("INSERT INTO engineering_events(workspace,revision,event,authorization,reference,checksum,created) VALUES(?,?,?,?,?,?,?)")
    .run(workspace, revision, event, policyAuthorization, reference, checksum, Date.now());
}

function row(id: string) {
  const workspace = database().prepare("SELECT * FROM workspaces WHERE id=?").get(id) as Workspace | undefined;
  if (!workspace) throw new BridgeError("Unknown workspace.");
  return workspace;
}

function snapshot(id: string, revision: number): Snapshot {
  const record = database().prepare("SELECT files FROM revisions WHERE workspace=? AND revision=?").get(id, revision);
  if (typeof record?.files !== "string") throw new BridgeError("Unknown workspace revision.");
  return JSON.parse(record.files);
}

function workspaceResources(id: string, revision: number): ResourceChange[] {
  return database().prepare(`SELECT r.path,r.baseline,r.content FROM workspace_resource_revisions r
    WHERE r.workspace=? AND r.revision=(SELECT MAX(v.revision) FROM workspace_resource_revisions v
      WHERE v.workspace=r.workspace AND v.path=r.path AND v.revision<=?) ORDER BY r.path`).all(id, revision).map(record => ({
    path: String(record.path), before: JSON.parse(String(record.baseline)), after: JSON.parse(String(record.content)),
  }));
}

function resourceMetadata(resources: ResourceChange[]) {
  return resources.map(({path,before,after}) => ({
    path, binary: true, change: before === null ? "created" : after === null ? "deleted" : "modified",
    beforeSha256: before?.sha256 ?? null, afterSha256: after?.sha256 ?? null,
    beforeBytes: before?.bytes ?? null, afterBytes: after?.bytes ?? null,
  }));
}

function changedResources(id: string, revision: number) {
  return workspaceResources(id, revision).filter(change => change.before?.sha256 !== change.after?.sha256);
}

// The journal can also refer to binary bytes. NUL is forbidden in text snapshots.
const resourceTag = "\0bridge-resource:";
function journalResource(ref: BlobRef | null) {
  return ref === null ? null : resourceTag + JSON.stringify(ref);
}
function journalRef(value: string | null | undefined): BlobRef | null {
  return value?.startsWith(resourceTag) ? JSON.parse(value.slice(resourceTag.length)) : null;
}

function operationDiff(before: Snapshot, after: Snapshot, compact = true) {
  const paths = new Set([...before, ...after].filter(([,value]) => !!journalRef(value)).map(([path]) => path));
  const result = diff(before.filter(([path]) => !paths.has(path)), after.filter(([path]) => !paths.has(path)), compact);
  if (!paths.size) return result;
  const old = new Map(before), next = new Map(after);
  const resources = [...paths].sort().map(path => ({path,before:journalRef(old.get(path)),after:journalRef(next.get(path))}));
  return {...result, checksum: hash(JSON.stringify([result.checksum,resources])), resources};
}

async function access(id: string, write = false, expectedProject?: string) {
  const workspace = row(id);
  if (expectedProject && workspace.project !== expectedProject) throw new BridgeError("Workspace belongs to another project.");
  const data = snapshot(id, workspace.revision);
  const project = await pickProject(workspace.project, data.map(([path]) => path), write, true,"engineering");
  if (!samePath(project.root, workspace.root) || (write && (!workspaceWriteEnabled(project) || workspace.closed))) {
    throw new BridgeError("Workspace is closed or unavailable under the current owner policy.");
  }
  for (const {path} of workspaceResources(id, workspace.revision)) {
    if (!engineeringResourceAllowed(project,path,write)) throw new BridgeError("Workspace resource permission changed.");
  }
  return { workspace, project, data };
}

function checkSize(data: Snapshot, project: Project) {
  const limit = projectBudgets(project).snapshotBytes;
  if (data.reduce((sum, [, content]) => sum + Buffer.byteLength(content ?? ""), 0) > limit) {
    throw new BridgeError("Workspace exceeds its byte budget: " + limit);
  }
}

export { source as readWorkspaceSource };

async function source(project: Project, path: string) {
  try {
    const value = await readText(project.root, path, projectFileLimit(project));
    requireSafeText(value, path, projectFileLimit(project), project);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Verify every existing parent and distinguish a missing leaf from a dangling link.
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      try { await checkedDirectory(project.root, parts.slice(0, i).join("/")); }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
          const parent = join(project.root, ...parts.slice(0, i));
          if (await lstat(parent).then(() => true, () => false)) throw new BridgeError("Unsafe parent directory.");
          return null;
        }
        throw cause;
      }
    }
    if (await lstat(join(project.root, path)).then(() => true, () => false)) throw new BridgeError("Unsafe file path.");
    return null;
  }
}

async function scopeEntry(project: Project, path: string) {
  const stage = "scope_resolution";
  try { safePath(path); }
  catch { throw new BridgeDiagnosticError("SCOPE_PATH_DENIED", stage, "Scope path is outside the Bridge file policy."); }
  if (isArchivedPath(project, path)) {
    throw new BridgeDiagnosticError("SCOPE_PATH_DENIED", stage, "Archived paths are unavailable in scope.");
  }
  try {
    const parts = path.split("/");
    let absolute = project.root;
    for (const [index, part] of parts.entries()) {
      absolute = join(absolute, part);
      const stat = await lstat(absolute);
      const leaf = index === parts.length - 1;
      if (stat.isSymbolicLink() || !samePath(await realpath(absolute), absolute) ||
        (!stat.isDirectory() && !(leaf && stat.isFile() && stat.nlink === 1))) {
        throw new BridgeDiagnosticError("SCOPE_UNSAFE_PATH", stage, "Scope requires unlinked directories or regular files. Check " + path);
      }
      if (leaf) {
        if (stat.isDirectory() && projectEngineeringEnabled(project) && !ordinaryEngineeringPath(project,path))
          throw new BridgeDiagnosticError("SCOPE_PATH_DENIED", stage, "Scope directory is outside the project engineering policy.");
        return stat.isDirectory() ? "directory" : "file";
      }
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new BridgeDiagnosticError("SCOPE_PATH_NOT_FOUND", stage, "Scope path does not exist: " + path);
    throw new BridgeDiagnosticError("SCOPE_PATH_UNAVAILABLE", stage, "Cannot inspect scope path: " + path, code);
  }
}

export async function workspaceSelection(project: Project, scope: string[] | "project") {
  if (!project.freedomMode) throw new BridgeError("Scope selection requires Freedom Mode.");
  const allowed = (path: string) => allowsEngineeringSnapshotFile(project,path,true,
    projectEngineeringEnabled(project) || isProjectReadOnlyRoot(project,path));
  const directories: string[] = [];
  const exactFiles = new Set<string>();
  if (scope !== "project") for (const path of new Set(scope)) {
    if (await scopeEntry(project, path) === "directory") {
      directories.push(path);
    } else {
      if (!allowed(path)) {
        throw new BridgeDiagnosticError("SCOPE_FILE_DENIED", "scope_resolution", "Scope file is outside the editable file policy: " + path);
      }
      exactFiles.add(path);
    }
  }
  if (scope !== "project" && !directories.length) return { files: [...exactFiles], exactFiles, directories };
  const { stdout } = await gitCommand(project, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    ...directories]);
  const inventoryFiles = stdout.split("\0").filter(Boolean).filter(path => {
    try { return allowed(path); } catch { return false; }
  });
  return { files: [...new Set([...inventoryFiles, ...exactFiles])].sort(), exactFiles, directories };
}

export async function createWorkspace(projectId: string, files: string[], scope?: string[] | "project") {
  const project = await pickProject(projectId, files, true, true,"engineering");
  if (!project.freedomMode && files.length > 64) throw new BridgeError("Select at most 64 files outside Freedom Mode.");
  const explicit = new Set(files);
  const selection = scope ? await workspaceSelection(project, scope) : undefined;
  if (selection) {
    files = [...new Set([...files, ...selection.files])];
    for (const path of selection.exactFiles) explicit.add(path);
  }
  const omitted: string[] = [];
  if (!workspaceWriteEnabled(project)) throw new BridgeError("Workspace engineering is disabled by the owner.");
  if (projectEngineeringEnabled(project)) await verifyEngineeringPaths(project.root,files);
  const data: Snapshot = [];
  const pathKeys = new Set(files.map(path => path.toLowerCase()));
  if (pathKeys.size !== files.length) throw new BridgeError("Workspace paths collide by case.");
  for (const path of files) {
    const parts = path.toLowerCase().split("/");
    parts.pop();
    for (; parts.length; parts.pop()) {
      if (pathKeys.has(parts.join("/"))) throw new BridgeError("Workspace paths must refer to separate files.");
    }
    let content;
    try { content = await source(project, path); }
    catch (error) {
      if (!scope || explicit.has(path) || !(error instanceof BridgeError)) throw error;
      omitted.push(path);
      continue;
    }
    if (content === null && (selection?.exactFiles.has(path) || engineeringReadOnlyFile(project,path))) {
      throw new BridgeDiagnosticError("SCOPE_PATH_NOT_FOUND", "scope_resolution", "Scope path does not exist: " + path);
    }
    if (scope && !explicit.has(path) && content === null) continue;
    if (content === null && !workspaceFileOperationAllowed(project,"allowCreate")) {
      throw new BridgeError("Creation of this selected file is disabled by the owner.");
    }
    data.push([path, content]);
  }
  if (!data.length) throw new BridgeError("No permitted text files to capture.");
  checkSize(data, project);
  const commit = await (async () => {
    const top = (await gitRead(project.root, ["rev-parse", "--show-toplevel"]))?.trim();
    return top && samePath(top, project.root) ? (await gitRead(project.root, ["rev-parse", "--verify", "HEAD"]))?.trim() ?? "" : "";
  })().catch(() => "");
  const id = randomUUID();
  const now = Date.now();
  transaction(() => {
    if (!project.freedomMode && Number(database().prepare("SELECT count(*) AS n FROM workspaces").get()?.n) >= 128) {
      throw new BridgeError("Local workspace storage limit reached.");
    }
    database().prepare("INSERT INTO workspaces VALUES(?,?,?,0,?,?,NULL,?)")
      .run(id, projectId, project.root, now, now, /^[a-f0-9]{40,64}$/.test(commit) ? commit : null);
    database().prepare("INSERT INTO revisions VALUES(?,0,?,'snapshot',?,NULL)").run(id, JSON.stringify(data), now);
    audit(id, 0, "workspace_created");
  });
  return { ...await workspaceInfo(id), omittedCount: omitted.length, omittedPaths: omitted.slice(0, 50) };
}

export async function workspaceInfo(id: string, offset = 0, limit = 100) {
  const { workspace: w, data, project } = await access(id);
  const base = new Map(snapshot(id, 0));
  const files = [...data.map(([path, text]) => ({ path, hash: text === null ? null : hash(text),
    baseHash: base.get(path) == null ? null : hash(base.get(path)!), exists: text !== null,
    ...(isProjectReadOnlyFile(project,path) ? {readOnly:true} : {}) })),
    ...workspaceResources(id, w.revision).map(({ path, before, after }) => ({
      path, hash: after?.sha256 ?? null, baseHash: before?.sha256 ?? null, exists: after !== null, binary: true, bytes: after?.bytes ?? null,
    }))];
  return { workspaceId: id, projectId: w.project, revision: w.revision, baseCommit: w.head,
    status: w.closed ? "closed" : "open", lifecycle: workspaceLifecycle(w), lock: "revision_compare_and_swap",
    createdAt: new Date(w.created).toISOString(), updatedAt: new Date(w.updated).toISOString(),
    fileCount: files.length, nextFileOffset: files.length > offset + limit ? offset + limit : null,
    files: files.slice(offset, offset + limit),
    history: database().prepare("SELECT revision,actor,created,task FROM revisions WHERE workspace=? ORDER BY revision DESC LIMIT 100").all(id),
    handoffs: database().prepare("SELECT task AS taskId,revision FROM handoffs WHERE workspace=? ORDER BY rowid DESC LIMIT 30").all(id),
    audit: database().prepare("SELECT revision,event,authorization,reference,checksum,created FROM engineering_events WHERE workspace=? ORDER BY sequence DESC LIMIT 50").all(id),
    projectOperations: database().prepare("SELECT id AS operationId,revision,state,branch,commit_id AS commitId,updated FROM project_operations WHERE workspace=? ORDER BY rowid DESC LIMIT 20").all(id),
    pending: database().prepare("SELECT id AS patchId,revision,checksum,expires,approved FROM patches WHERE workspace=? AND applied IS NULL AND expires>? ORDER BY rowid DESC LIMIT 30").all(id, Date.now()),
  };
}

const workspaceArchiveAfter = 7 * 24 * 60 * 60 * 1000;
const appliedWorkspace = `EXISTS(SELECT 1 FROM project_operations o
  WHERE o.workspace=w.id AND o.revision=w.revision AND o.state IN ('applied','committed','pushed'))
  AND NOT EXISTS(SELECT 1 FROM project_operations o WHERE o.workspace=w.id AND o.state IN
    ('applying','reverting','committing','pushing','recovery_required','commit_index_recovery'))`;

function workspaceLifecycle(workspace: Workspace) {
  if (workspace.closed) return "archived";
  const applied = database().prepare("SELECT 1 FROM workspaces w WHERE w.id=? AND " + appliedWorkspace).get(workspace.id);
  if (applied) return "applied";
  return Date.now() - workspace.updated >= workspaceArchiveAfter ? "stale_open" : "open";
}

export async function listWorkspaces(projectId: string, limit = 50, offset = 0) {
  const project = await pickProject(projectId, []);
  const now = Date.now();
  transaction(() => {
    const records = database().prepare(`SELECT w.id,w.revision FROM workspaces w WHERE w.project=? AND w.root=? AND w.closed IS NULL
      AND w.updated<=? AND ${appliedWorkspace}
      AND NOT EXISTS(SELECT 1 FROM patches p WHERE p.workspace=w.id AND p.applied IS NULL AND p.expires>?)
      AND NOT EXISTS(SELECT 1 FROM check_runs c WHERE c.workspace=w.id AND c.state IN ('queued','queued_v2','running'))
      AND NOT EXISTS(SELECT 1 FROM handoffs h WHERE h.workspace=w.id) LIMIT 100`).all(projectId, project.root, now - workspaceArchiveAfter, now);
    for (const record of records) {
      database().prepare("UPDATE workspaces SET closed=? WHERE id=?").run(now, record.id);
      audit(String(record.id), Number(record.revision), "workspace_auto_archived");
    }
  });
  const entries = database().prepare("SELECT * FROM workspaces WHERE project=? AND root=? ORDER BY closed IS NOT NULL, updated DESC, id LIMIT ? OFFSET ?")
    .all(projectId, project.root, limit + 1, offset) as Workspace[];
  return { workspaces: entries.slice(0, limit).map(w => ({ workspaceId: w.id, revision: w.revision,
    status: w.closed ? "closed" : "open", lifecycle: workspaceLifecycle(w), updatedAt: new Date(w.updated).toISOString() })),
    nextOffset: entries.length > limit ? offset + limit : null };
}

export async function closeWorkspace(id: string, revision: number) {
  await access(id, true);
  const now = Date.now();
  transaction(() => {
    if (!database().prepare("UPDATE workspaces SET closed=?,updated=? WHERE id=? AND revision=? AND closed IS NULL").run(now, now, id, revision).changes) {
      throw new BridgeError("Workspace is closed or its revision changed.");
    }
    audit(id, revision, "workspace_closed");
  });
  return { workspaceId: id, revision, status: "closed" };
}

function unified(before: string | null, after: string | null, path: string, compact: boolean) {
  // Git's C quoting preserves paths with spaces, Unicode, and tabs.
  const quote = (p: string) => '"' + [...Buffer.from(p)].map((c) =>
    c === 34 ? '\\"' : c >= 32 && c < 127 ? String.fromCharCode(c) : "\\" + c.toString(8).padStart(3, "0")).join("") + '"';
  const a = quote("a/" + path), b = quote("b/" + path);
  const old = before ? before.match(/[^\n]*\n|[^\n]+$/g)! : [];
  const next = after ? after.match(/[^\n]*\n|[^\n]+$/g)! : [];
  const kind = before === null ? "new file mode 100644\n" : after === null ? "deleted file mode 100644\n" : "";
  const header = `diff --git ${a} ${b}\n${kind}`;
  if (!old.length && !next.length) return header;
  const block = (records: string[], sign: string) => records.map((line) =>
    sign + line + (line.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join("");
  let prefix = 0, suffix = 0;
  if (compact && before !== null && after !== null) {
    while (prefix < Math.min(old.length, next.length) && old[prefix] === next[prefix]) prefix++;
    while (suffix < Math.min(old.length, next.length) - prefix && old.at(-1 - suffix) === next.at(-1 - suffix)) suffix++;
  }
  const start = Math.max(0, prefix - 3);
  const end = Math.max(0, suffix - 3);
  const oldCount = old.length - start - end, nextCount = next.length - start - end;
  const body = block(old.slice(start, prefix), " ") + block(old.slice(prefix, old.length - suffix), "-")
    + block(next.slice(prefix, next.length - suffix), "+") + block(old.slice(old.length - suffix, old.length - end), " ");
  return header + `--- ${before === null ? "/dev/null" : a}\n+++ ${after === null ? "/dev/null" : b}\n`
    + `@@ -${oldCount ? start + 1 : start},${oldCount} +${nextCount ? start + 1 : start},${nextCount} @@\n` + body;
}

function diff(before: Snapshot, after: Snapshot, compact = true) {
  const base = new Map(before);
  const changes = after.filter(([path, value]) => (base.get(path) ?? null) !== value);
  const files = changes.map(([path, value]) => ({ path, change: base.get(path) == null ? "created" : value === null ? "deleted" : "modified" }));
  const patch = changes.map(([path, value]) => unified(base.get(path) ?? null, value, path, compact)).join("");
  return { files, patch, checksum: hash(patch) };
}

function preview(result: ReturnType<typeof diff>) {
  const safe = result.patch;
  const patch = Buffer.from(safe).subarray(0, maxPreview).toString("utf8");
  return { ...result, patch, truncated: patch !== safe, patchBytes: Buffer.byteLength(safe) };
}

function validateDiff(project: Project, result: ReturnType<typeof diff>, ...snapshots: Snapshot[]) {
  if (result.files.some(({path}) => engineeringReadOnlyFile(project,path)))
    throw new BridgeError("Changes to read-only workspace dependencies cannot be integrated.");
  const paths = new Set(result.files.map(({ path }) => path));
  for (const data of snapshots) for (const [path, content] of data) {
    if (paths.has(path) && content !== null) requireSafeText(content, path, projectFileLimit(project), project);
  }
}
function changedData(data: Snapshot, project: Project, changes: Change[]): Snapshot {
  const next = new Map(data);
  const seen = new Set<string>();
  for (const { path, content } of changes) {
    safePath(path);
    if (!allowsEngineeringFile(project, path, true) || (!next.has(path) && (!project.freedomMode || content === null)) || seen.has(path)) throw new BridgeError("Changes must name distinct, selected workspace paths.");
    seen.add(path);
    const before = next.get(path) ?? null;
    if (content === null && !workspaceFileOperationAllowed(project,"allowDelete")) throw new BridgeError("Deletion is disabled.");
    if (content !== null) {
      requireSafeText(content, path, projectFileLimit(project), project);
      if (before === null && !workspaceFileOperationAllowed(project,"allowCreate")) {
        throw new BridgeError("Creation is disabled for this path.");
      }
    }
    next.set(path, content);
  }
  const output = [...next];
  checkSize(output, project);
  return output;
}

export async function prepareTextEdits(id: string, revision: number, description: string, reason: string,
  edits: { path: string; expectedHash: string; replacements: { find: string; replace: string }[] }[]) {
  const { workspace, data } = await access(id, true);
  if (workspace.revision !== revision) throw new BridgeError("Workspace revision changed.");
  const selected = new Map(data);
  const changes = edits.map(({ path, expectedHash, replacements }) => {
    const original = selected.get(path);
    if (original == null || hash(original) !== expectedHash) throw new BridgeError("File checksum differs: " + path);
    const ranges = replacements.map(({ find, replace }) => {
      const start = original.indexOf(find);
      if (start < 0 || original.indexOf(find, start + 1) >= 0) throw new BridgeError("Replacement must match exactly once: " + path);
      return { start, end: start + find.length, replace };
    }).sort((a, b) => b.start - a.start);
    let content = original, boundary = original.length;
    for (const range of ranges) {
      if (range.end > boundary) throw new BridgeError("Text replacements overlap: " + path);
      content = content.slice(0, range.start) + range.replace + content.slice(range.end);
      boundary = range.start;
    }
    return { path, content };
  });
  return preparePatch(id, revision, { description, reason, changes });
}

async function verifyNewWorkspacePaths(project: Project, data: Snapshot, changes: Change[]) {
  if (!project.freedomMode) return;
  const canonical = projectEngineeringEnabled(project);
  const keyOf = (path: string) => canonical || process.platform === "win32" ? path.toLowerCase() : path;
  const present = new Set(data.map(([path]) => keyOf(path)));
  for (const {path} of changes) if (!allowsEngineeringFile(project,path,true))
    throw new BridgeError("File is outside the workspace policy: " + path);
  if (canonical && changes.length)
    await verifyEngineeringPaths(project.root,[...data.map(([path]) => path),...changes.map(change => change.path)]);
  for (const { path } of changes) {
    if (data.some(([existing]) => existing === path)) continue;
    const key = keyOf(path);
    if (present.has(key) || [...present].some(item => item.startsWith(key + "/") || key.startsWith(item + "/")))
      throw new BridgeError("Workspace path conflicts with an existing path: " + path);
    if (await source(project, path) !== null) throw new BridgeError("New workspace path already exists in the project: " + path);
    present.add(key);
  }
}

async function validateWorkspaceResources(workspace: Workspace, project: Project, data: Snapshot, input: PatchInput) {
  const previous = new Map(workspaceResources(workspace.id, workspace.revision).map(change => [change.path, change]));
  for (const {path} of input.changes) for (const existing of previous.keys()) {
    const key = path.toLowerCase(), other = existing.toLowerCase();
    if (key === other || key.startsWith(other + "/") || other.startsWith(key + "/"))
      throw new BridgeError("Text patch conflicts with a workspace resource: " + path);
  }
  const paths = [...data.map(([path]) => path), ...input.changes.map(change => change.path), ...previous.keys()].map(path => path.toLowerCase());
  for (const { path, before, after } of input.resources ?? []) {
    if (!input.sourceTaskId || !engineeringResourceAllowed(project,path,true) ||
        (!before && !workspaceFileOperationAllowed(project,"allowCreate")) || (!after && !workspaceFileOperationAllowed(project,"allowDelete"))) {
      throw new BridgeError("Resource change is outside the workspace policy: " + path);
    }
    const key = path.toLowerCase();
    const prior = previous.get(path);
    if (paths.some(other => other.startsWith(key + "/") || key.startsWith(other + "/") || (other === key && !prior))) {
      throw new BridgeError("Resource path conflicts with a workspace path: " + path);
    }
    if (!prior) paths.push(key);
    if (projectEngineeringEnabled(project)) await verifyEngineeringPaths(project.root,[path]);
    let current = prior?.after?.sha256 ?? null;
    if (!prior) {
      const live = await readExactFile(project.root, path, checkpointBlobLimit).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (live) current = sha(live);
    }
    if (current !== (before?.sha256 ?? null)) throw new BridgeError("Workspace baseline conflicts with the saved task: " + path);
    for (const ref of [before, after]) if (ref) validateFreedomMedia(project, path, await readCheckpointBlob(ref));
    previous.set(path, {path, before: prior ? prior.before : before, after});
  }
  return previous;
}

async function validateImportedScope(project: Project, data: Snapshot, input: PatchInput) {
  const plan = input.isolatedWritePlan;
  if (!plan) return;
  await verifyIsolatedOutputPaths(project,plan);
  const before = new Map(data);
  for (const {path,content} of input.changes)
    verifyIsolatedChange(project,plan,path,before.get(path) == null,content === null);
  for (const {path,before,after} of input.resources ?? [])
    verifyIsolatedChange(project,plan,path,!before,!after);
}

export async function preparePatch(id: string, revision: number, input: PatchInput) {
  const { workspace, project, data } = await access(id, true);
  if (workspace.revision !== revision) throw new BridgeError("Workspace revision changed.");
  const payload = JSON.stringify({ ...input, description: redact(input.description), reason: redact(input.reason) });
  await validateImportedScope(project,data,input);
  await verifyNewWorkspacePaths(project, data, input.changes);
  await validateWorkspaceResources(workspace, project, data, input);
  const next = changedData(data, project, input.changes);
  const result = diff(data, next);
  if (!result.files.length && !input.resources?.length) throw new BridgeError("Patch has no changes.");
  validateDiff(project, result, data, next);
  if (!project.freedomMode && !input.sourceTaskId && Buffer.byteLength(result.patch) > maxPreview) throw new BridgeError("Patch exceeds the full review limit; split it into smaller operations.");
  const patchId = randomUUID(), expires = Date.now() + expiresIn;
  const checksum = hash(JSON.stringify([patchId, id, revision, expires, payload]));
  transaction(() => {
    const current = row(id);
    if (current.closed || current.revision !== revision) throw new BridgeError("Workspace revision changed.");
    const count = database().prepare("SELECT count(*) AS n FROM patches WHERE workspace=?").get(id);
    if (!project.freedomMode && Number(count?.n) >= 80) throw new BridgeError("Workspace patch history limit reached.");
    database().prepare("INSERT INTO patches VALUES(?,?,?,?,?,?,NULL,NULL)").run(patchId, id, revision, payload, checksum, expires);
    audit(id, revision, "patch_prepared", patchId, checksum);
  });
  return { workspaceId: id, patchId, baseRevision: revision, approvalHash: checksum, expiresAt: new Date(expires).toISOString(),
    status: "ready_to_apply", authorization: policyAuthorization, ...preview(result),
    ...(input.resources?.length && { files: [...result.files, ...resourceMetadata(input.resources)] }) };
}

export async function prepareDirectProjectPatch(projectId: string, expectedHead: string, input: {
  description: string; reason: string; changes: Array<{ path: string; content: string; expectedHash: string | null }>;
}) {
  const paths = input.changes.map(change => change.path);
  const project = await pickProject(projectId, paths, true);
  if (!project.trustedDeveloper) throw new BridgeError("Trusted Developer is disabled for this project.");
  await requireGitWrite(project, expectedHead);
  const expected = new Map(input.changes.map(change => [change.path, change.expectedHash]));
  const verify = (data: Snapshot) => {
    for (const [path, content] of data) {
      if ((content === null ? null : hash(content)) !== expected.get(path)) throw new BridgeError("Selected project file changed: " + path);
    }
  };
  verify(await currentFiles(project, paths.map(path => [path, null])));
  const workspace = await createWorkspace(projectId, paths);
  verify(snapshot(workspace.workspaceId, 0));
  const { workspaceId: _, ...patch } = await preparePatch(workspace.workspaceId, 0, {
    description: input.description, reason: input.reason,
    changes: input.changes.map(({ path, content }) => ({ path, content })), projectHead: expectedHead,
  });
  return { ...patch, projectId, expectedHead };
}

function patchRow(id: string) {
  const record = database().prepare("SELECT * FROM patches WHERE id=?").get(id) as Patch | undefined;
  if (!record || record.checksum !== hash(JSON.stringify([id, record.workspace, record.revision, record.expires, record.payload]))) {
    throw new BridgeError("Unknown or invalid patch.");
  }
  if (record.applied !== null || record.expires <= Date.now()) throw new BridgeError("Patch is already applied or expired.");
  return record;
}

export async function applyPatch(id: string, checksum: string) {
  const record = patchRow(id);
  if (record.checksum !== checksum) throw new BridgeError("Patch integrity check failed.");
  const { workspace, project, data } = await access(record.workspace, true);
  if (workspace.revision !== record.revision) throw new BridgeError("Workspace revision changed.");
  const input: PatchInput = JSON.parse(record.payload);
  if (input.projectHead && !project.trustedDeveloper) throw new BridgeError("Trusted Developer permission was revoked.");
  await validateImportedScope(project,data,input);
  await verifyNewWorkspacePaths(project, data, input.changes);
  const resources = await validateWorkspaceResources(workspace, project, data, input);
  const next = changedData(data, project, input.changes);
  const revision = transaction(() => {
    if (database().prepare(`SELECT 1 FROM project_operations WHERE workspace=? AND state IN ('applying','reverting')`).get(record.workspace)) {
      throw new BridgeError("A repository operation is in progress for this workspace.");
    }
    if (database().prepare("SELECT 1 FROM check_runs WHERE workspace=? AND state IN (\x27queued\x27,\x27queued_v2\x27,\x27running\x27)").get(record.workspace)) {
      throw new BridgeError("A check is active for this workspace.");
    }
    const current = patchRow(id);
    if (current.checksum !== checksum) throw new BridgeError("Patch integrity check failed.");
    const now = Date.now();
    if (!database().prepare("UPDATE workspaces SET revision=revision+1,updated=? WHERE id=? AND closed IS NULL AND revision=?")
      .run(now, workspace.id, record.revision).changes) throw new BridgeError("Workspace revision changed.");
    const nextRevision = record.revision + 1;
    database().prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?)")
      .run(workspace.id, nextRevision, JSON.stringify(next), input.sourceTaskId ? "codex" : "chatgpt", now, input.sourceTaskId ?? null);
    for (const {path} of input.resources ?? []) {
      const resource = resources.get(path)!;
      database().prepare("INSERT INTO workspace_resource_revisions VALUES(?,?,?,?,?)")
        .run(workspace.id, nextRevision, path, JSON.stringify(resource.before), JSON.stringify(resource.after));
    }
    database().prepare("UPDATE patches SET applied=? WHERE id=?").run(now, id);
    audit(workspace.id, nextRevision, "patch_applied", id, checksum);
    return nextRevision;
  });
  if (input.projectHead) {
    const change = diff(snapshot(workspace.id, 0), next);
    return applyWorkspaceToProject(workspace.id, revision, change.checksum, input.projectHead, input.description, false, () => false, true);
  }
  return { workspaceId: workspace.id, revision, status: "applied", authorization: policyAuthorization,
    files: [...diff(data, next).files, ...resourceMetadata(input.resources ?? [])] };
}

async function confirm(display: object, expected: string) {
  if (!process.stdin.isTTY) throw new BridgeError("This command requires an interactive local terminal.");
  console.log(JSON.stringify(display, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (value) => "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0")));
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if ((await terminal.question("Type the displayed hash to confirm: ")).trim() !== expected) throw new BridgeError("Confirmation was cancelled.");
  } finally { terminal.close(); }
}

export async function approvePatch(id: string) {
  const record = patchRow(id);
  const { workspace } = await access(record.workspace, true);
  if (workspace.revision !== record.revision) throw new BridgeError("Workspace revision changed.");
  console.log(JSON.stringify({ patchId: id, approvalHash: record.checksum, status: "ready_to_apply", authorization: policyAuthorization }));
}

export async function workspaceDiff(id: string, offset: number, limit: number, expectedHash?: string) {
  const { workspace, data, project } = await access(id);
  const before = snapshot(id, 0);
  const resources = changedResources(id, workspace.revision);
  const result = operationDiff([...before, ...resources.map(({path,before}) => [path,journalResource(before)] as [string,string|null])],
    [...data, ...resources.map(({path,after}) => [path,journalResource(after)] as [string,string|null])]);
  validateDiff(project, result, before, data);
  if ((offset !== 0 && !expectedHash) || (expectedHash && expectedHash !== result.checksum))
    throw new BridgeDiagnosticError("DIFF_REVISION_CHANGED", "workspace_diff", "Request the first page and pass its checksum to continue.");
  if (offset > result.patch.length) throw new BridgeError("Diff offset is outside the patch.");
  let end = Math.min(offset + limit, result.patch.length);
  const splitPair = (index: number) => /[\uD800-\uDBFF]/.test(result.patch[index - 1] ?? "") &&
    /[\uDC00-\uDFFF]/.test(result.patch[index] ?? "");
  if (splitPair(offset)) throw new BridgeError("Diff offset splits a Unicode character.");
  if (splitPair(end)) end += end - offset === 1 ? 1 : -1;
  return { workspaceId: id, revision: workspace.revision, files: result.files, checksum: result.checksum,
    patch: result.patch.slice(offset, end), patchBytes: Buffer.byteLength(result.patch), totalCharacters: result.patch.length,
    truncated: end < result.patch.length, nextOffset: end < result.patch.length ? end : null,
    ...(resources.length && { binaryChanges: resourceMetadata(resources), textPatchOnly: true }) };
}

async function exportData(id: string) {
  const { workspace, project, data } = await access(id);
  if (changedResources(id, workspace.revision).length)
    throw new BridgeError("This workspace contains binary changes. Materialize the revision to keep files and resource bytes together.");
  const base = snapshot(id, 0), result = diff(base, data);
  validateDiff(project, result, base, data);
  const original = new Map(base);
  const conflicts: string[] = [];
  for (const { path } of result.files) {
    if (await source(project, path) !== (original.get(path) ?? null)) conflicts.push(path);
  }
  return { workspace, result, conflicts };
}

export async function prepareWorkspaceExport(id: string, evidence?: (id: string, revision: number) => Promise<object[]>) {
  const { workspace, result, conflicts } = await exportData(id);
  const automaticExportAvailable = await workspaceExportRoot().then(() => true, () => false);
  const checkEvidence = evidence ? await evidence(id, workspace.revision) : [];
  if (row(id).revision !== workspace.revision) throw new BridgeError("Workspace revision changed during export preview.");
  return { workspaceId: id, revision: workspace.revision, ...preview(result), conflicts, automaticExportAvailable, checkEvidence,
    exportable: !!result.files.length && !conflicts.length,
    verification: checkEvidence.length ? "Automated checks verified for the current inputs of this revision."
      : "No matching automated check evidence recorded for this revision and its current inputs." };
}

export async function saveWorkspaceExport(id: string, revision: number, checksum: string) {
  const { workspace, project } = await access(id);
  if (!project.allowTasks || !project.directEngineering) throw new BridgeError("Workspace export permission is disabled.");
  const root = await workspaceExportRoot();
  const current = await exportData(id);
  const { result } = current;
  if (!result.patch || current.conflicts.length || current.workspace.revision !== revision || result.checksum !== checksum ||
      row(id).revision !== revision) throw new BridgeError("Export integrity or revision check failed.");
  const latest = await access(id);
  if (!latest.project.allowTasks || !latest.project.directEngineering || latest.workspace.revision !== revision ||
      !samePath(await workspaceExportRoot(), root)) throw new BridgeError("Workspace or export policy changed.");
  const file = id + "-r" + revision + ".patch";
  audit(id, revision, "export_requested", file, checksum);
  try {
    await publishFile(join(root, file), result.patch, hash(result.patch), { transaction: publish => transaction(() => {
      if (row(id).revision !== revision) throw new BridgeError("Workspace revision changed during export.");
      publish();
      audit(id, revision, "patch_exported", file, checksum);
    }) });
  } catch (error) {
    audit(id, revision, "export_failed", file, checksum);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BridgeError("This workspace revision is already exported.");
    throw error;
  }
  return { workspaceId: workspace.id, revision, checksum, file, status: "exported", authorization: policyAuthorization };
}

export async function exportWorkspace(id: string, destination: string) {
  if (!isAbsolute(destination)) throw new BridgeError("Use an absolute export destination.");
  const { workspace, conflicts, result } = await exportData(id);
  if (!result.patch || conflicts.length) throw new BridgeError("Patch is empty or conflicts with the original.");
  await confirm({ workspaceId: id, revision: workspace.revision, destination, ...preview(result) }, result.checksum);
  const current = await exportData(id);
  if (current.conflicts.length || current.workspace.revision !== workspace.revision || current.result.checksum !== result.checksum) {
    throw new BridgeError("Workspace or original changed during export.");
  }
  await writeFile(destination, result.patch, { flag: "wx", mode: 0o600 });
  console.log("Patch exported. From the original project use git apply --check before applying.");
}

export async function workspaceTaskPaths(id: string, revision: number, projectId: string) {
  const { workspace, project, data } = await access(id, false, projectId);
  if (workspace.closed || workspace.revision !== revision || !project.freedomMode)
    throw new BridgeDiagnosticError("workspace_revision_unavailable", "scope_resolution", "Select an open workspace at its current revision in a Freedom Mode project.");
  return data.map(([path]) => path);
}

export async function workspaceInput(id: string, revision: number, projectId: string, files: string[], write: boolean, allowNew = false,
    readOnlyInputs = false) {
  const { workspace, data, project } = await access(id, write, projectId);
  if (workspace.closed || workspace.revision !== revision)
    throw new BridgeDiagnosticError("workspace_revision_unavailable", "scope_resolution", "Select an open workspace at its current revision.");
  const selected = new Map<string, string>();
  const content = new Map(data);
  for (const path of files) if (!allowsEngineeringSnapshotFile(project,path,write,readOnlyInputs))
    throw new BridgeError("Selected workspace input is outside the task policy.");
  if (projectEngineeringEnabled(project) && files.length) await verifyEngineeringPaths(project.root,files);
  for (const path of files) {
    const dependency = readOnlyInputs && engineeringReadOnlyFile(project,path);
    const text = dependency && !content.has(path) ? await source(project,path) : content.get(path);
    if (dependency && text == null) throw new BridgeError("Read-only dependency is absent: " + path);
    if ((!content.has(path) && !dependency && !(allowNew && project.freedomMode && write)) || (!write && text == null)) throw new BridgeError("Selected file is absent from this workspace revision.");
    if (text != null) {
      requireSafeText(text, path, projectFileLimit(project), project);
      selected.set(path, text);
    }
  }
  return selected;
}

export async function materializeWorkspace(id: string, destination: string) {
  if (!isAbsolute(destination)) throw new BridgeError("Use an absolute, new local directory.");
  const { workspace, data, project } = await access(id);
  for (const [path, content] of data) if (content !== null) requireSafeText(content, path, projectFileLimit(project), project);
  const resources = workspaceResources(id, workspace.revision);
  const checksum = hash(JSON.stringify([id, workspace.revision, destination, data, resources]));
  const files = data.filter(([, text]) => text !== null).map(([path]) => path);
  await confirm({ workspaceId: id, revision: workspace.revision, destination,
    files: [...files, ...resources.filter(resource => resource.after).map(resource => resource.path)], checksum }, checksum);
  const current = await access(id);
  if (current.workspace.revision !== workspace.revision) throw new BridgeError("Workspace revision changed.");
  for (const [path, content] of current.data) if (content !== null) requireSafeText(content, path, projectFileLimit(current.project), current.project);
  const contents = new Map<string, string | Buffer>(data.flatMap(([path, text]) => text === null ? [] : [[path, text]]));
  for (const resource of resources) if (resource.after) {
    const bytes = await readCheckpointBlob(resource.after);
    validateFreedomMedia(current.project, resource.path, bytes);
    contents.set(resource.path, bytes);
  }
  await writeFiles(destination, contents);
  console.log("Snapshot copied. Run checks locally only after reviewing the executable content.");
}

export function recordHandoff(taskId: string, workspaceId: string, revision: number) {
  transaction(() => {
    const current = row(workspaceId);
    if (current.closed || current.revision !== revision) throw new BridgeError("Workspace closed or revision changed.");
    const previous = database().prepare("SELECT workspace,revision FROM handoffs WHERE task=?").get(taskId);
    if (previous) {
      if (previous.workspace !== workspaceId || previous.revision !== revision) throw new BridgeError("Task workspace handoff changed.");
      return;
    }
    database().prepare("INSERT INTO handoffs VALUES(?,?,?)").run(taskId, workspaceId, revision);
    audit(workspaceId, revision, "codex_handoff", taskId);
  });
}

async function readSource(projectId: string, path: string, workspaceId?: string, requestedRevision?: number) {
  if (!workspaceId) {
    if (requestedRevision !== undefined) throw new BridgeError("A historical revision requires workspaceId.");
    const project = await pickProject(projectId, [path],false,false,"engineering");
    if (projectEngineeringEnabled(project)) await verifyEngineeringPaths(project.root,[path]);
    const text = await readText(project.root, path, projectFileLimit(project)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new BridgeDiagnosticError("FILE_NOT_FOUND","source_read","File is absent from the project: " + path);
      throw error;
    });
    return { text, changed: null, revision: null, reviews: project.reviewedContent[path] };
  }
  const { workspace, data, project } = await access(workspaceId, false, projectId);
  const revision = requestedRevision ?? workspace.revision;
  if (!allowsEngineeringFile(project, path)) throw new BridgeError("File is outside the current policy.");
  const text = new Map(revision === workspace.revision ? data : snapshot(workspaceId, revision)).get(path);
  if (text == null) throw new BridgeDiagnosticError("FILE_NOT_FOUND","source_read","File is absent from this workspace revision: " + path);
  return { text, changed: new Map(snapshot(workspaceId, 0)).get(path) !== text, revision, reviews: project.reviewedContent[path] };
}

export async function fileContent(projectId: string, path: string, offset: number, limit: number,
  expectedHash?: string, workspaceId?: string, requestedRevision?: number) {
  const { text, revision, reviews } = await readSource(projectId, path, workspaceId, requestedRevision);
  const safe = redact(text, path, reviews), checksum = hash(safe);
  if (offset && expectedHash !== checksum) throw new BridgeError("Use the checksum of the first page.");
  if (offset > safe.length || /^[\uDC00-\uDFFF]$/.test(safe.charAt(offset))) throw new BridgeError("Invalid content offset.");
  let end = Math.min(safe.length, offset + limit);
  if (/^[\uDC00-\uDFFF]$/.test(safe.charAt(end))) end++;
  return { path, revision, checksum, totalCharacters: safe.length, redacted: safe !== text,
    text: safe.slice(offset, end), nextOffset: end < safe.length ? end : null };
}

export async function fileInfo(projectId: string, path: string, workspaceId?: string) {
  const { text, changed, revision } = await readSource(projectId, path, workspaceId);
  return { path, bytes: Buffer.byteLength(text), lineCount: lines(text).length, type: extname(path).toLowerCase() || "text",
    hash: hash(text), changed, revision };
}

export async function fileRange(projectId: string, path: string, from: number, to: number, workspaceId?: string, requestedRevision?: number) {
  if (to < from) throw new BridgeError("endLine must be at least startLine.");
  const { text, revision, reviews } = await readSource(projectId, path, workspaceId, requestedRevision);
  const actual = lines(text), safe = lines(redact(text, path, reviews));
  // A multi-line secret redaction changes line numbering. Suppress the whole response in that case.
  if (actual.length !== safe.length) throw new BridgeError("File contains redacted multi-line content.");
  const result = [];
  let budget = 32 * 1024;
  for (let i = from - 1; i < Math.min(to, from + 199, safe.length); i++) {
    const line = Buffer.from(safe[i]);
    if (budget < Math.min(line.length, 4096)) break;
    result.push({ line: i + 1, text: line.subarray(0, 4096).toString("utf8"), truncated: line.length > 4096 });
    budget -= Math.min(line.length, 4096);
  }
  const next = from + result.length;
  const diagnostics = secretDiagnostics(text, path, reviews).filter(({ line }) => line >= from && line < next);
  return { path, hash: hash(text), revision, lineCount: actual.length, lines: result, ...(diagnostics.length ? { diagnostics } : {}),
    truncated: next <= Math.min(to, safe.length) || result.some((line) => line.truncated), nextStartLine: next <= safe.length ? next : null };
}

type Search = { projectId: string; workspaceId?: string; query: string; regex: boolean; caseSensitive: boolean; under?: string;
  extensions?: string[]; limit: number; context: number; cursor?: string };
export async function searchCode(input: Search) {
  const { projectId, workspaceId, query, regex, caseSensitive, under, extensions, limit, context } = input;
  if (under) safePath(under);
  let match: (line: string) => boolean;
  if (regex) {
    // A deliberately bounded grammar: literals, dots, anchors and non-quantified character classes.
    if (!/^(?:\\[.\-\\\[\]^$]|\[\^?[a-zA-Z0-9_ \-]+\]|[a-zA-Z0-9_ .^$:/,-])+$/.test(query)) {
      throw new BridgeError("Regex supports literals, dots, anchors, and simple character classes.");
    }
    let expression;
    try { expression = new RegExp(query, caseSensitive ? "u" : "iu"); }
    catch { throw new BridgeError("Invalid regular expression."); }
    match = (line) => expression.test(line);
  } else {
    const needle = caseSensitive ? query : query.toLowerCase();
    match = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }
  const project = await pickProject(projectId, []);
  const direct = workspaceId ? await access(workspaceId, false, projectId) : null;
  const available = direct ? null : await inventory(project, under, 12_000);
  const contents: Snapshot = direct?.data ?? available!.files.map(({ path }) => [path, null]);
  contents.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const revision = direct?.workspace.revision ?? null;
  const binding = hash(JSON.stringify([projectId, workspaceId, query, regex, caseSensitive, under, extensions, context, revision]));
  const cursorSchema = z.strictObject({ binding: z.string().length(64), path: z.string().min(1).max(240),
    line: z.number().int().min(0).max(131_072), fileHash: z.string().length(64).optional() });
  let cursor: z.output<typeof cursorSchema> | undefined;
  if (input.cursor) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"))); }
    catch { throw new BridgeError("cursor is invalid. Restart this search without a cursor."); }
    if (cursor.binding !== binding) throw new BridgeError("cursor does not match the query or the workspace revision.");
  }
  const hits: { path: string; line: number; excerpts: { line: number; text: string }[] }[] = [];
  let budget = 1024 * 1024, output = 32 * 1024, scannedFiles = 0, unreadableFiles = 0;
  const result = (p?: string, line = 0, fileHash?: string) => {
    const nextCursor = p ? Buffer.from(JSON.stringify({ binding, path: p, line, fileHash })).toString("base64url") : null;
    const inventoryIncomplete = available?.truncated ?? false;
    return { hits, revision, nextCursor, inventoryIncomplete, scannedFiles, unreadableFiles,
      truncated: Boolean(nextCursor || inventoryIncomplete), complete: !nextCursor && !inventoryIncomplete && !unreadableFiles };
  };
  for (const [path, cached] of contents) {
    if (cursor && path < cursor.path) continue;
    if (under && path !== under && !path.startsWith(under + "/")) continue;
    if (extensions && !extensions.includes(extname(path).toLowerCase().slice(1))) continue;
    if (direct && cached === null) continue;
    let text;
    try { text = cached ?? await readText(project.root, path, projectFileLimit(project)); } catch { unreadableFiles++; continue; }
    const fileHash = hash(text);
    if (cursor?.path === path && cursor.fileHash && cursor.fileHash !== fileHash) {
      throw new BridgeError("Search file changed since the previous page. Restart without a cursor.");
    }
    budget -= Buffer.byteLength(text);
    if (budget < 0) return result(path);
    scannedFiles++;
    const raw = lines(text), clean = lines(redact(text, path, project.reviewedContent[path]));
    if (raw.length !== clean.length) continue;
    for (const [index, line] of clean.entries()) {
      if (cursor?.path === path && index < cursor.line) continue;
      if (!match(line)) continue;
      const excerpts = clean.slice(Math.max(0, index - context), index + context + 1).map((entry, offset) => ({
        line: Math.max(0, index - context) + offset + 1, text: Buffer.from(entry).subarray(0, 512).toString("utf8"),
      }));
      output -= Buffer.byteLength(JSON.stringify(excerpts)) + Buffer.byteLength(path);
      if (output < 0 || hits.length >= limit) return result(path, index, fileHash);
      hits.push({ path, line: index + 1, excerpts });
    }
  }
  return result();
}

export async function projectChecks(projectId: string) {
  const project = await pickProject(projectId, []);
  const global = (await configuration()).buildRunner;
  const checks = (project.directEngineering?.localChecks ?? []).map(({ id, recipe, timeoutSeconds, fullBrowserTimeoutSeconds }) => {
    const runner = project.allowTasks && recipe ? project.buildRunner : undefined;
    const android = recipe?.startsWith("android-");
    const cam05 = isCam05Recipe(recipe);
    const docker = cam05 ? false : android ? runner?.androidDocker && (recipe !== "android-instrumented-tests" || runner.androidDocker.instrumented)
      : !recipe?.startsWith("bridge-") && runner?.imageId;
    const native = process.platform === "win32" && (cam05 ? process.arch === "x64" && !!runner?.cam05?.[recipe]
      : android ? runner?.android && !runner.androidDocker && ["android-debug-build", "android-unit-tests"].includes(recipe!)
      : (runner?.appServer || runner?.dependencyCache?.windowsNpm) && ["typecheck", "unit-tests", "web-build"].includes(recipe!)
        || project.trustedDeveloper && runner?.appServer && recipe?.startsWith("bridge-") &&
          (recipe !== "bridge-tests" || !!runner.bridgeTestTools));
    const backend = global?.appServer && native ? "app-server" : global?.dockerExecutable && docker ? "docker" : null;
    return { checkId: id, recipe, timeoutSeconds, ...(fullBrowserTimeoutSeconds !== undefined && { fullBrowserTimeoutSeconds }),
      ...(cam05 && { nativeMode: runner?.cam05?.[recipe]?.development?.checkId === id ? "development" : "reviewed" }),
      executorRegistered: backend !== null, backend };
  });
  const replay = project.buildRunner?.privateJvmReplay;
  return { projectId, profiles: project.directEngineering?.checkProfiles ?? {},
    execution: checks.some(check => check.executorRegistered) ? "registered_isolated_runner" : "local_owner_only",
    recentRuns: database().prepare("SELECT id AS checkRunId,CASE WHEN state='queued_v2' THEN 'queued' ELSE state END AS status,requested FROM check_runs WHERE project=? ORDER BY rowid DESC LIMIT 12").all(projectId),
    checks: replay ? [...checks, {checkId:replay.checkId, recipe:privateJvmRecipe,
      timeoutSeconds:privateReplayTimeoutSeconds, executorRegistered:false, backend:null}] : checks };
}

export async function prepareProjectCheck(projectId: string, expectedHead: string, checkId: string) {
  const project = await pickProject(projectId, []);
  const check = project.directEngineering?.localChecks.find(({ id }) => id === checkId);
  if (!check) throw new BridgeError("Check is unavailable under local project policy.");
  const git = await gitTarget(project);
  if (git.head !== expectedHead) throw new BridgeError("Git HEAD changed. Refresh the check request.");
  const dirty = Boolean((await gitCommand(project, ["status", "--porcelain", "--untracked-files=normal"])).stdout);
  return { projectId, checkId, git, worktreeDirty: dirty, state: "requires_local_owner", instructions: redact(check.instructions),
    automatedExecution: false, provenance: "expected_head_only_uncommitted_changes_may_exist" };
}

export async function checkWorkspace(workspaceId: string, allowClosed = false) {
  const { workspace, project, data } = await access(workspaceId);
  if (workspace.closed && !allowClosed) throw new BridgeError("Workspace is closed.");
  return { project, revision: workspace.revision, data, base: snapshot(workspaceId, 0),
    resources: changedResources(workspaceId, workspace.revision) };
}

type ProjectOperation = { id: string; workspace: string; root: string; revision: number; checksum: string; base: string; edited: string;
  head: string; branch: string; description: string; dirty: string; state: string; pid: number | null; commit_id: string | null };
const mutableOperations = "'applying','reverting','committing','pushing','recovery_required','commit_index_recovery'";

function operation(id: string) {
  const record = database().prepare("SELECT * FROM project_operations WHERE id=?").get(id) as ProjectOperation | undefined;
  if (!record) throw new BridgeError("Unknown project operation.");
  return record;
}

function updateOperation(record: ProjectOperation, state: string, event: string, commit: string | null = record.commit_id) {
  transaction(() => {
    database().prepare("UPDATE project_operations SET state=?,pid=NULL,commit_id=?,updated=? WHERE id=?")
      .run(state, commit, Date.now(), record.id);
    audit(record.workspace, record.revision, event, record.id, record.checksum);
  });
}

export function healthyOwner(pid: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function canReserve(root: string, except?: string) {
  const live = database().prepare("SELECT task FROM direct_reservations WHERE root=?").get(root);
  if (live && live.task !== except) throw new BridgeError("A direct writer is active or requires local recovery.");
  const structural = database().prepare("SELECT id,root FROM structural_operations WHERE state IN ('applying','recovering','recovery_required')").all();
  if (structural.some(item => item.id !== except && samePath(String(item.root), root))) {
    throw new BridgeError("A structural operation is active or requires recovery.");
  }
  const actions = database().prepare("SELECT root FROM git_actions WHERE state IN ('running','recovery_required')").all();
  if (actions.some((action) => samePath(String(action.root), root))) throw new BridgeError("Another Git action is active or requires review.");
  const checks = database().prepare("SELECT root FROM check_runs WHERE state IN (\x27queued\x27,\x27queued_v2\x27,\x27running\x27)").all();
  if (checks.some((check) => samePath(String(check.root), root))) throw new BridgeError("A build check is active for this repository.");
  const busy = database().prepare(`SELECT id,root FROM project_operations WHERE state IN (${mutableOperations})`).all();
  if (busy.some((item) => item.id !== except && samePath(String(item.root), root))) {
    throw new BridgeError("Another repository operation is active or requires targeted recovery.");
  }
}

function reserve(record: ProjectOperation, state: string, allowed: string[]) {
  transaction(() => {
    const current = operation(record.id);
    canReserve(current.root, record.id);
    if (!allowed.includes(current.state) || healthyOwner(current.pid)) throw new BridgeError("Operation state changed or a writer is still active.");
    database().prepare("UPDATE project_operations SET state=?,pid=?,updated=? WHERE id=?")
      .run(state, process.pid, Date.now(), record.id);
    audit(record.workspace, record.revision, state, record.id, record.checksum);
  });
}

async function operationProject(record: ProjectOperation, reviewOnly = false) {
  const w = row(record.workspace);
  const base = JSON.parse(record.base) as Snapshot;
  const data = JSON.parse(record.edited) as Snapshot;
  const resourcePaths = new Set([...base,...data].filter(([,value])=>journalRef(value)).map(([path])=>path));
  const project = await pickProject(w.project, reviewOnly ? [] : base.filter(([path])=>!resourcePaths.has(path)).map(([path]) => path), !reviewOnly);
  if ((!reviewOnly && (!project.workflow || !project.directEngineering)) || !samePath(project.root, record.root)) {
    throw new BridgeError("Original repository access was revoked or changed.");
  }
  for (const path of resourcePaths) if (!project.trustedDeveloper || !binaryAllowed(project,path,!reviewOnly))
    throw new BridgeError("Project resource permission changed.");
  if (operationDiff(base, data).checksum !== record.checksum && operationDiff(base, data, false).checksum !== record.checksum)
    throw new BridgeError("Project operation journal integrity check failed.");
  const recovered = database().prepare("SELECT data,digest FROM recovered_project_bytes WHERE operation=?").get(record.id);
  if (recovered && hash(String(recovered.data)) !== recovered.digest) throw new BridgeError("Recovered physical bytes failed their checksum.");
  return { project, base, data: recovered ? JSON.parse(String(recovered.data)) as Snapshot : data };
}

async function operationSource(project: Project, path: string) {
  if (!project.trustedDeveloper || !binaryAllowed(project,path,true)) return source(project,path);
  const bytes = await readExactFile(project.root,path,checkpointBlobLimit).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return bytes === null ? null : journalResource({sha256:sha(bytes),bytes:bytes.length});
}

async function currentFiles(project: Project, selected: Snapshot) {
  const result: Snapshot = [];
  for (const [path] of selected) result.push([path, await operationSource(project, path)]);
  return result;
}

function conflictsWith(actual: Snapshot, expected: Snapshot) {
  const version = new Map(expected);
  return actual.filter(([path, text]) => version.get(path) !== text).map(([path]) => path);
}

async function validateTransfer(project: Project, before: Snapshot, after: Snapshot) {
  const paths = before.map(([path]) => path);
  const attrs = (await gitCommand(project, ["check-attr", "-z", "filter", "working-tree-encoding", "--", ...paths])).stdout.split("\0");
  for (let i = 0; i + 2 < attrs.length; i += 3) {
    if (!["unspecified", "unset"].includes(attrs[i + 2])) throw new BridgeError("Unsupported Git conversion for " + attrs[i]);
  }
  // Git checks path and patch structure. It is deliberately not used to write, because
  // its checkout conversions can rewrite CRLF or encoding after the check.
  await applyGitPatch(project, operationDiff(before, after).patch, true);
}

export async function writeProjectFiles(project: Project, before: Snapshot, after: Snapshot) {
  const expected = new Map(before);
  for (const [path, text] of after) {
    const old = expected.get(path);
    if (old === text) continue;
    if (isProjectReadOnlyFile(project,path)) throw new BridgeError("Write targets a read-only project path: " + path);
    const target = join(project.root, safePath(path));
    if (await operationSource(project, path) !== old) throw new BridgeError("Selected file changed: " + path);
    if (text === null) {
      await unlink(target);
      continue;
    }
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const segment = parts.slice(0, i).join("/");
      try { await checkedDirectory(project.root, segment); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(join(project.root, segment));
        await checkedDirectory(project.root, segment);
      }
    }
    const mode = old === null ? 0o644 : (await lstat(target)).mode & 0o777;
    const ref = journalRef(text);
    if (ref && (!project.trustedDeveloper || !binaryAllowed(project,path,true))) throw new BridgeError("Resource write permission changed.");
    const bytes = ref && await readCheckpointBlob(ref);
    if (bytes) validateFreedomMedia(project,path,bytes);
    const content = bytes ?? text;
    const authorize = async () => {
      if (await operationSource(project, path) !== old) throw new BridgeError("Selected file changed: " + path);
    };
    if (old === null) {
      await publishFile(target, content, sha(content), { mode, authorize });
    } else {
      const temporary = join(dirname(target), ".bridge-" + randomUUID() + ".tmp");
      await writeFile(temporary, content, { flag: "wx", mode });
      try {
        await authorize();
        await rename(temporary, target);
      } finally { await unlink(temporary).catch(() => {}); }
    }
    if (await operationSource(project, path) !== text) throw new BridgeError("Physical bytes differ after transfer: " + path);
  }
}

async function applyGitPatch(project: Project, patch: string, check: boolean) {
  if (!patch) return;
  await gitCommand(project, ["apply", ...(check ? ["--check"] : []), "--whitespace=nowarn", "-p1", "-"], { input: patch });
}

async function rollbackFiles(project: Project, base: Snapshot, edited: Snapshot) {
  const first = new Map(base), last = new Map(edited);
  const actual = await currentFiles(project, base);
  const conflicts = actual.filter(([path, text]) => text !== first.get(path) && text !== last.get(path)).map(([path]) => path);
  if (conflicts.length) return conflicts;
  await writeProjectFiles(project, actual, base);
  return conflictsWith(await currentFiles(project, base), base);
}

export async function applyWorkspaceToProject(id: string, revision: number, checksum: string, expectedHead: string,
    description: string, previewOnly: boolean, handoffActive: () => boolean, requireTrustedDeveloper = false) {
  const { workspace, project, data } = await access(id, true);
  const resources = changedResources(id,workspace.revision);
  if (requireTrustedDeveloper && !project.trustedDeveloper) throw new BridgeError("Trusted Developer permission was revoked.");
  if (!project.workflow && !previewOnly) throw new BridgeError("Original repository writes are disabled for this project.");
  const target = await gitTarget(project);
  if (workspace.revision !== revision) throw new BridgeError("Workspace revision changed.");
  const initial = snapshot(id, 0);
  const change = operationDiff([...initial,...resources.map(({path,before})=>[path,journalResource(before)] as [string,string|null])],
    [...data,...resources.map(({path,after})=>[path,journalResource(after)] as [string,string|null])]);
  if ((!change.patch && !resources.length) || change.checksum !== checksum) {
    throw new BridgeError("Empty patch or failed integrity check.");
  }
  validateDiff(project, change, initial, data);
  const selected = new Set(change.files.map(({ path }) => path));
  const original = new Map(initial);
  const before: Snapshot = [...selected].map(path => [path, original.get(path) ?? null]);
  const after = data.filter(([path]) => selected.has(path));
  for (const resource of resources) {
    selected.add(resource.path);
    before.push([resource.path,journalResource(resource.before)]);
    after.push([resource.path,journalResource(resource.after)]);
    for (const ref of [resource.before,resource.after]) if (ref) await readCheckpointBlob(ref);
  }
  for (const { change: type } of [...change.files,...resourceMetadata(resources)]) {
    if ((type === "created" && !project.directEngineering?.allowCreate) ||
        (type === "deleted" && !project.directEngineering?.allowDelete)) throw new BridgeError("Local file policy changed.");
  }
  const conflicts = conflictsWith(await currentFiles(project, before), before);
  const blockers = [
    !project.workflow && "workflow_not_configured",
    project.workflow && !target.matchesPolicy && "branch_not_authorized",
    target.head !== expectedHead && "git_head_changed",
    handoffActive() && "workspace_handoff_active",
  ].filter(Boolean);
  if (!conflicts.length) await validateTransfer(project, before, after);
  const baseline = new Map(before), final = new Map(after);
  const files = [...change.files.map(({ path, change: kind }) => ({ path, change: kind,
    beforeHash: baseline.get(path) == null ? null : hash(baseline.get(path)!),
    afterHash: final.get(path) == null ? null : hash(final.get(path)!) })), ...resourceMetadata(resources).map(resource => ({
      ...resource,beforeHash:resource.beforeSha256,afterHash:resource.afterSha256,
    }))];
  const { patch, patchBytes, truncated } = preview(change);
  const info = { workspaceId: id, revision, checksum, git: target, authorizedBranch: project.workflow?.branch ?? null,
    conflicts, blockers, files, diff: patch, diffTruncated: truncated, patchBytes };
  if (previewOnly || blockers.length || conflicts.length) return { ...info, status: previewOnly ? "preview" : "blocked",
    applicable: blockers.length === 0 && conflicts.length === 0 };

  const paths = [...selected];
  await requireGitWrite(project, expectedHead);
  const { stdout: dirty } = await gitCommand(project, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "HEAD", "--", ...paths]);
  const tracked = new Set<string>();
  const entries = (await gitCommand(project, ["ls-files", "--stage", "-z", "--", ...paths])).stdout.split("\0").filter(Boolean);
  for (const entry of entries) {
    const parsed = /^(100644|100755) [0-9a-f]+ 0\t(.+)$/s.exec(entry);
    if (!parsed) throw new BridgeError("Selected paths include unsupported Git entries or an unresolved index.");
    tracked.add(parsed[2]);
  }
  const preexisting = new Set(dirty.split("\0").filter(Boolean));
  for (const [path, content] of before) if (content !== null && !tracked.has(path)) preexisting.add(path);
  const record: ProjectOperation = { id: randomUUID(), workspace: id, root: project.root, revision, checksum,
    base: JSON.stringify(before), edited: JSON.stringify(after), head: expectedHead, branch: target.branch!,
    description: redact(description), dirty: JSON.stringify([...preexisting]), state: "applying", pid: process.pid, commit_id: null };
  transaction(() => {
    canReserve(project.root);
    const current = row(id);
    if (current.closed || current.revision !== revision || handoffActive()) throw new BridgeError("Workspace revision or handoff state changed.");
    database().prepare("INSERT INTO project_operations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(record.id, id, project.root, revision, checksum, record.base, record.edited, expectedHead, record.branch, record.description,
        record.dirty, record.state, record.pid, null, Date.now());
    audit(id, revision, "project_apply_prepared", record.id, checksum);
  });
  let attempted = false;
  try {
    const live = await operationProject(record);
    if (requireTrustedDeveloper && !live.project.trustedDeveloper) throw new BridgeError("Trusted Developer permission was revoked.");
    await requireGitWrite(live.project, expectedHead);
    await validateTransfer(live.project, before, after);
    if (conflictsWith(await currentFiles(live.project, before), before).length) throw new BridgeError("Selected project files changed during preparation.");
    attempted = true;
    await writeProjectFiles(live.project, before, after);
    if (conflictsWith(await currentFiles(live.project, after), after).length) throw new BridgeError("Project files changed during transfer.");
    updateOperation(record, "applied", "project_applied");
    return { ...info, status: "applied", operationId: record.id, authorization: policyAuthorization,
      revertible: true, commitBlockedByPreviousEdits: [...preexisting] };
  } catch (error) {
    let recovery = false;
    if (attempted) {
      try {
        await requireGitWrite(project, expectedHead);
        recovery = (await rollbackFiles(project, before, after)).length !== 0;
      } catch { recovery = true; }
    }
    updateOperation(record, recovery ? "recovery_required" : "failed_rolled_back", "project_apply_failed");
    return { ...info, status: recovery ? "recovery_required" : "failed_rolled_back", operationId: record.id,
      message: error instanceof BridgeError ? error.message : "Project update failed." };
  }
}

export async function revertProjectOperation(id: string, expectedHead: string) {
  const record = operation(id);
  const { project, base, data } = await operationProject(record);
  const git = await requireGitWrite(project, expectedHead);
  if (git.branch !== record.branch) throw new BridgeError("Revert must use the branch that received the operation.");
  const valid = new Set(["applied", "committed", "pushed", "recovery_required", "applying", "reverting"]);
  if (!valid.has(record.state) || healthyOwner(record.pid)) throw new BridgeError("Operation is not available for targeted revert.");
  const actual = await currentFiles(project, base);
  const first = new Map(base), last = new Map(data);
  const conflicts = actual.filter(([path, text]) => text !== first.get(path) && text !== last.get(path)).map(([path]) => path);
  if (conflicts.length) return { status: "blocked", operationId: id, conflicts };
  reserve(record, "reverting", [...valid]);
  try {
    const live = await operationProject(record);
    await requireGitWrite(live.project, expectedHead);
    const remaining = await rollbackFiles(live.project, base, data);
    updateOperation(record, remaining.length ? "recovery_required" : "reverted", "project_revert_finished");
    return { status: remaining.length ? "recovery_required" : "reverted", operationId: id,
      authorization: policyAuthorization, conflicts: remaining, commitId: record.commit_id };
  } catch {
    updateOperation(record, "recovery_required", "project_revert_failed");
    return { status: "recovery_required", operationId: id };
  }
}

export async function createProjectCommit(id: string, expectedHead: string, message: string) {
  const record = operation(id);
  const { project, data } = await operationProject(record);
  const git = await requireGitWrite(project, expectedHead);
  if (git.branch !== record.branch || git.head !== record.head || record.state !== "applied") {
    throw new BridgeError("Commit requires an applied operation and its original branch and HEAD.");
  }
  if (redact(message) !== message) throw new BridgeError("Commit message appears to contain sensitive data.");
  if ((JSON.parse(record.dirty) as string[]).length) throw new BridgeError("Selected files contained pre-existing edits at transfer; automatic commit would include them.");
  const files = data.map(([path]) => path);
  reserve(record, "committing", ["applied"]);
  const index = join(git.metadata, "index");
  const lock = index + ".lock";
  const temp = join(git.metadata, "bridge-index-" + record.id);
  let locked = false;
  let committed: string | null = null;
  try {
    await requireGitWrite(project, expectedHead);
    const handle = await open(lock, "wx", 0o600).catch(() => { throw new BridgeError("The Git index is locked."); });
    locked = true;
    await handle.close();
    if (conflictsWith(await currentFiles(project, data), data).length) throw new BridgeError("Selected project files changed after transfer.");
    const staged = await gitCommand(project, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--", ...files]);
    if (staged.stdout) throw new BridgeError("Selected files already have staged changes.");
    const stat = await lstat(index);
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink()) throw new BridgeError("The Git index is not a regular file.");
    await copyFile(index, temp);
    const newPaths = (JSON.parse(record.base) as Snapshot).filter(([, content]) => content === null).map(([path]) => path);
    if (newPaths.length) await gitCommand(project, ["add", "-N", "--", ...newPaths], { index: temp });
    await gitCommand(project, ["commit", "--only", "--no-verify", "--no-gpg-sign", "-m", message, "--", ...files], { index: temp });
    committed = (await gitTarget(project)).head;
    if (!oidPattern.test(committed) || committed === expectedHead) throw new BridgeError("Git did not create a new commit.");
    await copyFile(temp, lock);
    await rename(lock, index);
    locked = false;
    updateOperation(record, "committed", "project_committed", committed);
    return { operationId: id, status: "committed", commitId: committed, files, authorization: policyAuthorization };
  } catch (error) {
    const head = await gitTarget(project).catch(() => null);
    const changed = committed ?? (head && head.head !== expectedHead ? head.head : null);
    updateOperation(record, changed ? "commit_index_recovery" : "applied", "project_commit_failed", changed);
    if (changed) return { operationId: id, status: "commit_index_recovery", commitId: changed };
    throw error;
  } finally {
    if (locked) await unlink(lock).catch(() => {});
    await unlink(temp).catch(() => {});
  }
}

export async function pushProjectOperation(id: string, expectedHead: string) {
  const record = operation(id);
  const { project } = await operationProject(record);
  const target = await requireGitWrite(project, expectedHead);
  const remote = project.workflow?.pushRemote;
  if (!remote || target.branch !== record.branch || target.head !== record.commit_id || record.state !== "committed") {
    throw new BridgeError("Push requires the current, recorded Bridge commit and a pinned remote in local policy.");
  }
  reserve(record, "pushing", ["committed"]);
  try {
    const rewrites = await gitCommand(project, ["config", "--name-only", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"], { tolerate: [1] });
    if (rewrites.stdout) throw new BridgeError("Git URL rewrites are outside the pinned remote policy.");
    const resolved = (await gitCommand(project, ["remote", "get-url", "--push", "--all", remote.name])).stdout.trim();
    if (resolved !== remote.httpsUrl) throw new BridgeError("The active push URL differs from the locally pinned HTTPS remote.");
    const ref = "refs/heads/" + target.branch;
    const parent = (await gitCommand(project, ["rev-parse", "--verify", expectedHead + "^"])).stdout.trim();
    const advertised = (await gitCommand(project, ["ls-remote", "--refs", remote.httpsUrl, ref], { network: true })).stdout.trim();
    if (advertised !== parent + "\t" + ref) throw new BridgeError("Remote HEAD differs from this operation's parent; refresh before publishing.");
    const live = await operationProject(record);
    await requireGitWrite(live.project, expectedHead);
    if (live.project.workflow?.pushRemote?.httpsUrl !== remote.httpsUrl || live.project.workflow.pushRemote.name !== remote.name) throw new BridgeError("Push policy changed.");
    await gitCommand(live.project, ["push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no",
      remote.httpsUrl, expectedHead + ":" + ref], { network: true });
    updateOperation(record, "pushed", "project_pushed");
    return { operationId: id, status: "pushed", commitId: expectedHead, branch: target.branch, authorization: policyAuthorization };
  } catch (error) {
    updateOperation(record, "committed", "project_push_not_confirmed");
    throw error;
  }
}

const recoverableStates = ["recovery_required", "applying", "reverting"];
const normalizedText = (value: string | null) => value?.replace(/\r\n/g, "\n") ?? null;
const byteHash = (value: string | null) => value === null ? null : journalRef(value)?.sha256 ?? hash(value);

export async function listProjectOperations(projectId: string, limit: number, offset: number) {
  await pickProject(projectId, []);
  const rows = database().prepare(`SELECT o.id AS operationId,o.workspace AS workspaceId,o.revision,o.state,o.head,o.branch,o.updated
    FROM project_operations o JOIN workspaces w ON o.workspace=w.id WHERE w.project=? ORDER BY o.updated DESC,o.id LIMIT ? OFFSET ?`)
    .all(projectId, limit + 1, offset);
  return { operations: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

async function recoveryPlan(id: string) {
  const record = operation(id);
  const { project, base, data } = await operationProject(record);
  const git = await gitTarget(project);
  const actual = await currentFiles(project, base);
  const a = new Map(base), b = new Map(data);
  const files = actual.map(([path, value]) => {
    const before = a.get(path)!, after = b.get(path)!;
    const state = value === after ? "edited_exact" : value === before ? "base_exact"
      : normalizedText(value) === normalizedText(after) && normalizedText(value) !== normalizedText(before) ? "edited_eol_only"
      : normalizedText(value) === normalizedText(before) && normalizedText(value) !== normalizedText(after) ? "base_eol_only" : "conflict";
    return { path, state, beforeHash: byteHash(before), expectedHash: byteHash(after), actualHash: byteHash(value),
      actualNormalizedHash: byteHash(normalizedText(value)) };
  });
  const recoverable = recoverableStates.includes(record.state) && !healthyOwner(record.pid) &&
    git.head === record.head && git.branch === record.branch && git.matchesPolicy;
  const blocked = files.some(({ state }) => state === "conflict");
  const complete = files.every(({ state }) => state.startsWith("edited_"));
  const actions = recoverable && !blocked ? (complete ? ["confirm", "rollback"] : ["continue", "rollback"]) : [];
  const checksum = hash(JSON.stringify([record.id, record.state, record.checksum, git.head, git.branch, files]));
  return { record, project, base, data, actual, view: { operationId: id, workspaceId: record.workspace, revision: record.revision,
    state: record.state, originalHead: record.head, git, checksum, files, actions, exportTool: "prepare_workspace_export" } };
}

export async function inspectProjectOperation(id: string) {
  return (await recoveryPlan(id)).view;
}

export async function projectOperationReview(projectId: string, id: string) {
  const record = operation(id);
  if (row(record.workspace).project !== projectId) throw new BridgeError("The operation belongs to another project.");
  const { base, data } = await operationProject(record, true);
  if ([...base,...data].some(([,value])=>journalRef(value))) throw new BridgeError("Native text review does not include binary changes. Review workspace resource hashes separately.");
  const original = new Map(base);
  const changed = data.filter(([path, text]) => original.get(path) !== text);
  return { before: changed.map(([path]) => [path, original.get(path) ?? null] as const),
    after: changed, checksum: record.checksum, head: record.head };
}

export async function recoverProjectOperation(id: string, expectedHead: string, checksum: string,
    action: "confirm" | "continue" | "rollback", previewOnly: boolean) {
  const plan = await recoveryPlan(id);
  if (plan.view.checksum !== checksum || plan.view.git.head !== expectedHead || !plan.view.actions.includes(action)) {
    throw new BridgeError("Recovery preview changed, the operation is unavailable, or a file has unrelated edits.");
  }
  if (previewOnly) return { ...plan.view, status: "preview", action };
  const { record } = plan;
  // Confirm only records already applied bytes. Continue/rollback require repository writes.
  await requireGitWrite(plan.project, expectedHead);
  reserve(record, action === "rollback" ? "reverting" : "applying", recoverableStates);
  try {
    const live = await operationProject(record);
    await requireGitWrite(live.project, expectedHead);
    const actual = await currentFiles(live.project, plan.base);
    if (JSON.stringify(actual) !== JSON.stringify(plan.actual)) throw new BridgeError("Files changed after recovery preview.");
    const intended = action === "rollback" ? plan.base : action === "confirm" ? actual : plan.data;
    if (action !== "confirm") {
      await validateTransfer(live.project, actual, intended);
      await writeProjectFiles(live.project, actual, intended);
    }
    if (conflictsWith(await currentFiles(live.project, intended), intended).length) throw new BridgeError("Files changed during recovery.");
    await requireGitWrite(live.project, expectedHead);
    transaction(() => {
      if (action === "confirm") {
        const physical = JSON.stringify(intended);
        database().prepare("INSERT INTO recovered_project_bytes VALUES(?,?,?)").run(id, physical, hash(physical));
      }
      database().prepare("UPDATE project_operations SET state=?,pid=NULL,updated=? WHERE id=?")
        .run(action === "rollback" ? "reverted" : "applied", Date.now(), id);
      audit(record.workspace, record.revision, "project_recovery_" + action, id, checksum);
    });
  } catch (error) {
    updateOperation(record, "recovery_required", "project_recovery_failed");
    throw error;
  }
  return { operationId: id, action, status: action === "rollback" ? "reverted" : "applied", authorization: policyAuthorization };
}
