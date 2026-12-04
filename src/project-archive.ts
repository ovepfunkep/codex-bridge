import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { database, healthyOwner, transaction } from "./engineering.js";
import { gitCommand, gitTarget, oidPattern, requireGitWrite } from "./git-workflow.js";
import { BridgeError, checkedRoot, pickProject, safePath, samePath, stateRoot, workspaceExportRoot, writeFiles, type Project } from "./projects.js";
import { absent, approvedStructuralFile, binaryAllowed, readExactFile, requireStructuralText, structuralTextAllowed } from "./structural-files.js";

const compress = promisify(gzip), decompress = promisify(gunzip);
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const maxBytes = 16 * 1024 * 1024;
const lifetime = 30 * 60_000;

function requireArchivePolicy(project: Project) {
  if (!project.allowTasks || !project.trustedDeveloper) throw new BridgeError("Project archives require local Trusted Developer permission.");
}

async function archiveInputs(projectId: string, expectedHead: string, roots: string[]) {
  const project = await pickProject(projectId, []);
  requireArchivePolicy(project);
  for (const root of roots) safePath(root);
  const git = await gitTarget(project);
  if (git.head !== expectedHead) throw new BridgeError("Git HEAD changed.");
  const index = await gitCommand(project, ["ls-files", "--stage", "-z"]);
  const listed = await gitCommand(project, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...roots]);
  const candidates = [...new Set(listed.stdout.split("\0"))].filter(path => path && roots.some(root => path === root || path.startsWith(root + "/"))).sort();
  if (candidates.length > 1000) throw new BridgeError("Archive selection exceeds 1000 files.");
  const files = [];
  let bytes = 0, excludedFiles = 0;
  for (const path of candidates) {
    try { safePath(path); } catch { excludedFiles++; continue; }
    if (!structuralTextAllowed(project, path) && !binaryAllowed(project, path)) { excludedFiles++; continue; }
    const content = await approvedStructuralFile(project, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (content === null) { excludedFiles++; continue; }
    bytes += content.length;
    if (bytes > maxBytes) throw new BridgeError("Archive exceeds the source byte limit.");
    files.push({ path, bytes: content.length, sha256: digest(content), content: content.toString("base64") });
  }
  if (!files.length) throw new BridgeError("Archive selection contains no permitted existing files.");
  const indexAfter = await gitCommand(project, ["ls-files", "--stage", "-z"]);
  if (index.stdout !== indexAfter.stdout || (await gitTarget(project)).head !== expectedHead) {
    throw new BridgeError("Git HEAD or index changed while preparing the archive.");
  }
  return { project, files, bytes, excludedFiles, indexSha256: digest(index.stdout) };
}

function archiveDatabase() {
  const db = database();
  db.exec(`CREATE TABLE IF NOT EXISTS project_archive_plans(id TEXT PRIMARY KEY,project TEXT NOT NULL,root TEXT NOT NULL,
    head TEXT NOT NULL,selection TEXT NOT NULL,checksum TEXT NOT NULL,created INTEGER NOT NULL,archiveHash TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_archive_git(id TEXT PRIMARY KEY,ref TEXT NOT NULL,commitId TEXT,treeId TEXT,
    FOREIGN KEY(id) REFERENCES project_archive_plans(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS project_archive_active(id TEXT PRIMARY KEY,pid INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS project_archive_events(sequence INTEGER PRIMARY KEY,archive TEXT NOT NULL,action TEXT NOT NULL,
      state TEXT NOT NULL,authorization TEXT NOT NULL,created INTEGER NOT NULL)`);
  return db;
}

async function auditArchive<T>(id: string, action: "save" | "restore", remote: boolean, execute: () => Promise<T>) {
  const db = archiveDatabase();
  const authorization = remote ? "local_project_policy" : "local_owner";
  function event(state: string) {
    db.prepare("INSERT INTO project_archive_events(archive,action,state,authorization,created) VALUES(?,?,?,?,?)")
      .run(id, action, state, authorization, Date.now());
  }
  transaction(() => {
    const active = db.prepare("SELECT pid FROM project_archive_active WHERE id=?").get(id);
    if (active && healthyOwner(Number(active.pid))) throw new BridgeError("This archive already has an active operation.");
    db.prepare("INSERT OR REPLACE INTO project_archive_active(id,pid) VALUES (?,?)").run(id, process.pid);
    event("started");
  });
  let completed = false;
  try {
    const result = await execute();
    completed = true;
    return result;
  } finally {
    transaction(() => {
      event(completed ? "completed" : "failed");
      db.prepare("DELETE FROM project_archive_active WHERE id=?").run(id);
    });
  }
}

function manifest(inputs: Awaited<ReturnType<typeof archiveInputs>>) {
  return inputs.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }));
}

export async function previewProjectArchive(projectId: string, expectedHead: string, roots: string[], gitBranch = false) {
  const inputs = await archiveInputs(projectId, expectedHead, roots);
  const files = manifest(inputs);
  const archiveId = randomUUID(), now = Date.now();
  const ref = gitBranch ? "refs/heads/bridge-archive/" + archiveId : undefined;
  if (ref) await requireGitWrite(inputs.project, expectedHead);
  const checksum = digest(JSON.stringify([expectedHead, inputs.indexSha256, roots, inputs.excludedFiles, files, ...(ref ? [ref] : [])]));
  const db = archiveDatabase();
  transaction(() => {
    db.prepare("DELETE FROM project_archive_plans WHERE created<? AND archiveHash IS NULL AND id NOT IN (SELECT id FROM project_archive_active)").run(now - lifetime);
    db.prepare("INSERT INTO project_archive_plans VALUES (?,?,?,?,?,?,?,NULL)")
      .run(archiveId, projectId, inputs.project.root, expectedHead, JSON.stringify(roots), checksum, now);
    if (ref) db.prepare("INSERT INTO project_archive_git(id,ref) VALUES(?,?)").run(archiveId, ref);
  });
  return { archiveId, projectId, expectedHead, selected: roots, checksum, files, excludedFiles: inputs.excludedFiles,
    bytes: inputs.bytes, indexSha256: inputs.indexSha256, archiveBranch: ref?.slice(11) ?? null,
    state: "ready", expiresAt: new Date(now + lifetime).toISOString() };
}

async function decodeArchive(data: Buffer) {
  const decoded = await decompress(data, { maxOutputLength: 24 * 1024 * 1024 });
  const archive = JSON.parse(decoded.toString("utf8"));
  if (archive.format !== "codex-bridge-archive-v1" || !Array.isArray(archive.files) || archive.files.length > 1000) {
    throw new BridgeError("Invalid archive format.");
  }
  const files = new Map<string, Buffer>();
  const pathKeys = new Set<string>();
  for (const file of archive.files) {
    const path = safePath(file.path);
    const key = process.platform === "win32" ? path.toLowerCase() : path;
    if (pathKeys.has(key) || typeof file.content !== "string") throw new BridgeError("Invalid archive entry.");
    pathKeys.add(key);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.length !== file.bytes || digest(bytes) !== file.sha256) throw new BridgeError("Archive contents do not match the recorded hashes.");
    files.set(path, bytes);
  }
  return files;
}

export async function saveProjectArchive(archiveId: string, checksum: string, expectedHead?: string) {
  const db = archiveDatabase();
  const plan = db.prepare("SELECT * FROM project_archive_plans WHERE id=?").get(archiveId);
  const gitPlan = db.prepare("SELECT * FROM project_archive_git WHERE id=?").get(archiveId);
  if (!plan || plan.checksum !== checksum || Number(plan.created) < Date.now() - lifetime || (plan.archiveHash !== null && !gitPlan)) {
    throw new BridgeError("Archive preview is stale, already used, or does not match.");
  }
  if (expectedHead !== undefined && expectedHead !== plan.head) throw new BridgeError("HEAD does not match the archive preview.");
  return auditArchive(archiveId, "save", expectedHead !== undefined,
    () => saveArchivePreview(archiveId, checksum, expectedHead !== undefined));
}

async function saveArchivePreview(archiveId: string, checksum: string, remote: boolean) {
  const db = archiveDatabase();
  const plan = db.prepare("SELECT * FROM project_archive_plans WHERE id=?").get(archiveId);
  const gitPlan = db.prepare("SELECT * FROM project_archive_git WHERE id=?").get(archiveId);
  if (!plan || plan.checksum !== checksum || Number(plan.created) < Date.now() - lifetime || (plan.archiveHash !== null && !gitPlan)) {
    throw new BridgeError("Archive preview is stale, already used, or does not match.");
  }
  const roots = JSON.parse(String(plan.selection)) as string[];
  const inputs = await archiveInputs(String(plan.project), String(plan.head), roots);
  if (!samePath(inputs.project.root, String(plan.root)) ||
      digest(JSON.stringify([plan.head, inputs.indexSha256, roots, inputs.excludedFiles, manifest(inputs), ...(gitPlan ? [gitPlan.ref] : [])])) !== checksum) {
    throw new BridgeError("Git state, archive selection, or source bytes changed after preview.");
  }
  const root = await workspaceExportRoot(), name = "bridge-archive-" + archiveId + ".json.gz";
  const data = await compress(JSON.stringify({ format: "codex-bridge-archive-v1", projectId: plan.project,
    head: plan.head, indexSha256: inputs.indexSha256, files: inputs.files }));
  const verified = await decodeArchive(data);
  if (verified.size !== inputs.files.length) throw new BridgeError("Archive verification failed.");
  const temporary = join(root, "pending-" + randomUUID() + ".tmp");
  const destination = join(root, name);
  const archiveSha256 = digest(data);
  if (remote) {
    const current = await archiveInputs(String(plan.project), String(plan.head), roots);
    if (!samePath(current.project.root, inputs.project.root) ||
        digest(JSON.stringify([plan.head, current.indexSha256, roots, current.excludedFiles, manifest(current), ...(gitPlan ? [gitPlan.ref] : [])])) !== checksum ||
        !samePath(await workspaceExportRoot(), root)) throw new BridgeError("Archive inputs or export policy changed before publication.");
  }
  await writeFile(temporary, data, { mode: 0o600, flag: "wx" });
  try {
    try { await link(temporary, destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = await lstat(destination);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== data.length || !samePath(await realpath(destination), destination)
          || digest(await readFile(destination)) !== archiveSha256) throw new BridgeError("Archive destination already exists with different bytes.");
    }
    db.prepare("UPDATE project_archive_plans SET archiveHash=? WHERE id=?").run(archiveSha256, archiveId);
  } finally { await unlink(temporary); }
  const branch = gitPlan ? await saveArchiveBranch(archiveId, String(gitPlan.ref), String(plan.head), inputs) : undefined;
  return { archiveId, exportedFile: name, checksum, archiveSha256, verifiedFiles: verified.size, ...branch };
}

async function saveArchiveBranch(id: string, ref: string, head: string, inputs: Awaited<ReturnType<typeof archiveInputs>>) {
  const { project } = inputs;
  const { metadata } = await requireGitWrite(project, head);
  if (!await absent(join(metadata, "index.lock"))) throw new BridgeError("Git index is locked.");
  if ((await gitCommand(project, ["ls-files", "--unmerged", "-z"])).stdout) throw new BridgeError("Resolve the unmerged index before saving an archive branch.");
  const physicalIndex = await readExactFile(metadata, "index", 16 * 1024 * 1024);
  const saved = archiveDatabase().prepare("SELECT commitId,treeId FROM project_archive_git WHERE id=?").get(id);
  const existing = (await gitCommand(project, ["rev-parse", "--verify", ref], { tolerate: [128] })).stdout.trim();
  if (existing) {
    if (existing !== saved?.commitId) throw new BridgeError("Archive branch already exists with different contents.");
    return { archiveBranch: ref.slice(11), commitId: existing, treeId: saved.treeId };
  }
  await mkdir(join(stateRoot, "archive-index"), { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(await checkedRoot(join(stateRoot, "archive-index")), "index-"));
  const index = join(scratch, "index");
  try {
    const entries: string[] = [];
    const modes = new Map((await gitCommand(project, ["ls-files", "--stage", "-z"])).stdout.split("\0")
      .flatMap(line => { const match = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/s.exec(line); return match ? [[match[2], match[1]]] : []; }));
    for (const item of inputs.files) {
      const content = Buffer.from(item.content, "base64");
      const blob = (await gitCommand(project, ["hash-object", "-w", "--stdin"], { input: content })).stdout.trim();
      const expected = createHash(head.length === 64 ? "sha256" : "sha1").update("blob " + content.length + "\0").update(content).digest("hex");
      if (blob !== expected) throw new BridgeError("Git did not write the exact archived bytes.");
      entries.push((modes.get(item.path) ?? "100644") + " " + blob + "\t" + item.path + "\0");
    }
    await gitCommand(project, ["read-tree", "--empty"], { index });
    await gitCommand(project, ["update-index", "-z", "--index-info"], { index, input: entries.join("") });
    const treeId = (await gitCommand(project, ["write-tree"], { index })).stdout.trim();
    const actual = (await gitCommand(project, ["ls-tree", "-r", "-z", treeId])).stdout.split("\0").filter(Boolean);
    if (actual.length !== entries.length || actual.some(item => !entries.includes(item.replace(" blob ", " ") + "\0"))) {
      throw new BridgeError("The archive tree does not match the selected bytes.");
    }
    const commitId = (await gitCommand(project, ["-c", "user.name=Codex Bridge", "-c", "user.email=bridge@example.invalid",
      "commit-tree", "--no-gpg-sign", treeId, "-p", head, "-m", "Bridge archive " + id])).stdout.trim();
    if (!oidPattern.test(commitId) || !oidPattern.test(treeId)) throw new BridgeError("Git archive commit could not be verified.");
    if ((await requireGitWrite(project, head)).head !== head || !await absent(join(metadata, "index.lock")) ||
        !physicalIndex.equals(await readExactFile(metadata, "index", 16 * 1024 * 1024)) ||
        digest((await gitCommand(project, ["ls-files", "--stage", "-z"])).stdout) !== inputs.indexSha256) {
      throw new BridgeError("The checkout index changed before archive publication.");
    }
    const db = archiveDatabase();
    db.prepare("UPDATE project_archive_git SET commitId=?,treeId=? WHERE id=? AND commitId IS NULL").run(commitId, treeId, id);
    const proposed = db.prepare("SELECT commitId,treeId FROM project_archive_git WHERE id=?").get(id);
    if (!proposed || proposed.treeId !== treeId || typeof proposed.commitId !== "string" || !oidPattern.test(proposed.commitId)) {
      throw new BridgeError("The stored archive branch does not match the verified tree.");
    }
    await gitCommand(project, ["update-ref", "--stdin"], { input:
      "start\nverify HEAD " + head + "\ncreate " + ref + " " + proposed.commitId + "\nprepare\ncommit\n" });
    return { archiveBranch: ref.slice(11), commitId: proposed.commitId, treeId };
  } finally {
    await unlink(index).catch(() => {});
    await rmdir(scratch).catch(() => {});
  }
}

export async function restoreProjectArchive(archiveId: string, archiveSha256: string, receipt?: { checksum: string; expectedHead: string }) {
  const plan = archiveDatabase().prepare("SELECT checksum,head,archiveHash FROM project_archive_plans WHERE id=?").get(archiveId);
  if (!plan || plan.archiveHash !== archiveSha256 || (receipt && (plan.checksum !== receipt.checksum || plan.head !== receipt.expectedHead))) {
    throw new BridgeError("Archive receipt or HEAD does not match the preview.");
  }
  return auditArchive(archiveId, "restore", receipt !== undefined, async () => {
    const { files, root, project } = await archivedFiles(archiveId, archiveSha256);
    if (receipt) {
      requireArchivePolicy(project);
      if ((await gitTarget(project)).head !== receipt.expectedHead) throw new BridgeError("Git HEAD changed.");
      for (const [path, bytes] of files) {
        if (binaryAllowed(project, path)) continue;
        if (!structuralTextAllowed(project, path)) throw new BridgeError("File is outside the current archive policy: " + path);
        requireStructuralText(project, path, bytes);
      }
    }
    const destination = "restored-archive-" + archiveId + "-" + (receipt ? "mcp" : randomUUID().slice(0, 8));
    const target = join(root, destination);
    if (!receipt || await absent(target)) await writeFiles(target, files);
    if (receipt) {
      const physical = await checkedRoot(target);
      for (const [path, bytes] of files) {
        if (!(await readExactFile(physical, path, 4 * 1024 * 1024)).equals(bytes)) throw new BridgeError("Restored file verification failed.");
      }
    }
    return { archiveId, destination, restoredFiles: files.size };
  });
}

export async function archivedFiles(archiveId: string, archiveSha256: string, projectId?: string) {
  const plan = archiveDatabase().prepare("SELECT * FROM project_archive_plans WHERE id=?").get(archiveId);
  if (!plan || plan.archiveHash !== archiveSha256 || (projectId && plan.project !== projectId)) throw new BridgeError("Archive receipt does not match.");
  const project = await pickProject(String(plan.project), []);
  if (!samePath(project.root, String(plan.root))) throw new BridgeError("Archive project root changed.");
  const root = await workspaceExportRoot();
  const bytes = await readExactFile(root, "bridge-archive-" + archiveId + ".json.gz", 24 * 1024 * 1024);
  if (digest(bytes) !== archiveSha256) throw new BridgeError("Archive checksum changed.");
  const files = await decodeArchive(bytes);
  return { files, root, plan, project };
}

export async function projectArchiveStatus(archiveId: string) {
  const db = archiveDatabase();
  const plan = db.prepare("SELECT * FROM project_archive_plans WHERE id=?").get(archiveId);
  if (!plan) throw new BridgeError("Unknown archive.");
  const project = await pickProject(String(plan.project), []);
  if (!samePath(project.root, String(plan.root))) throw new BridgeError("Archive project root changed.");
  const saved = plan.archiveHash ? await archivedFiles(archiveId, String(plan.archiveHash)).catch(() => null) : null;
  const git = db.prepare("SELECT * FROM project_archive_git WHERE id=?").get(archiveId);
  const ref = git?.commitId ? await gitCommand(project, ["rev-parse", "--verify", String(git.ref)], { tolerate: [128] }).catch(() => null) : null;
  const tree = ref?.stdout.trim() === git?.commitId && git?.commitId
    ? await gitCommand(project, ["rev-parse", "--verify", String(git.commitId) + "^{tree}"]).catch(() => null) : null;
  const branchVerified = Boolean(tree && tree.stdout.trim() === git?.treeId);
  const events = db.prepare("SELECT action,state,authorization,created FROM project_archive_events WHERE archive=? ORDER BY sequence DESC LIMIT 20")
    .all(archiveId).reverse();
  return { archiveId, projectId: plan.project, head: plan.head, checksum: plan.checksum, events,
    state: saved ? (git && !branchVerified ? "git_branch_unconfirmed" : "saved")
      : plan.archiveHash ? "unavailable" : Number(plan.created) < Date.now() - lifetime ? "expired" : project.trustedDeveloper && project.allowTasks ? "ready" : "policy_blocked",
    archiveSha256: plan.archiveHash, restorable: Boolean(saved), verifiedFiles: saved?.files.size ?? 0,
    archiveBranch: git ? String(git.ref).slice(11) : null, commitId: branchVerified ? git?.commitId : null, branchVerified };
}
