import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { canReserve, database, transaction } from "./engineering.js";
import { checkedRemote, gitCommand, readGitBlob, gitTarget, oidPattern, requireGitWrite } from "./git-workflow.js";
import { allowsFile, BridgeError, enforceBudget, projectBudgets, isArchivedPath, isProjectReadOnlyFile, isProjectReadOnlyRoot, pickProject, redact, safePath, samePath, type Project } from "./projects.js";

import { absent, binaryAllowed, readExactFile, requireStructuralText, structuralTextAllowed, validateFreedomMedia } from "./structural-files.js";
import { structuralCommitReceipts } from "./structural-operations.js";

export type GitAction =
  | { kind: "pull"; expectedHead: string; expectedTrackingHead: string }
  | { kind: "commit"; expectedHead: string; paths: string[]; message: string; operationIds?: string[] }
  | { kind: "push"; expectedHead: string };
type FileReceipt = { path: string; checksum: string | null; mode: string };
type Plan = {
  projectId: string; root: string; branch: string; action: GitAction; paths: string[];
  index?: string; contents?: FileReceipt[]; tracking?: string; remote?: { name: string; httpsUrl: string }; remoteHead?: string; commits?: string[];
};
type RecordRow = { id: string; project: string; root: string; plan: string; checksum: string; state: string; pid: number | null; expires: number; result: string | null };
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const split = (value: string) => value.split("\0").filter(Boolean);

function journal(id: string) {
  const row = database().prepare("SELECT * FROM git_actions WHERE id=?").get(id) as RecordRow | undefined;
  if (!row || hash(row.plan) !== row.checksum) throw new BridgeError("Unknown or invalid Git preview.");
  return { row, plan: JSON.parse(row.plan) as Plan };
}

async function regularIndex(metadata: string) {
  const path = join(metadata, "index");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024 || !samePath(await realpath(path), path)) {
    throw new BridgeError("Expected a small unlinked Git index.");
  }
  return hash(await readFile(path));
}

async function requireIdleGit(project: Project, metadata: string) {
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-apply", "rebase-merge", "sequencer"]) {
    if (await lstat(join(metadata, marker)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    })) throw new BridgeError("Finish the existing Git operation first.");
  }
  const unmerged = (await gitCommand(project, ["ls-files", "-u", "-z"])).stdout;
  if (unmerged) throw new BridgeError("The Git index has conflicts.");
}

async function remoteHead(project: Project, remote: NonNullable<Plan["remote"]>, branch: string) {
  const ref = "refs/heads/" + branch;
  const [oid, advertised] = (await gitCommand(project, ["ls-remote", "--refs", remote.httpsUrl, ref], { network: true })).stdout.trim().split("\t");
  if (!oidPattern.test(oid) || advertised !== ref) throw new BridgeError("The configured remote branch is unavailable.");
  return oid;
}

async function fastForward(project: Project, from: string, to: string) {
  if (from === to) throw new BridgeError("The branch is already up to date.");
  if ((await gitCommand(project, ["merge-base", "--is-ancestor", from, to], { tolerate: [1] })).code) {
    throw new BridgeError("Only a fast-forward is allowed.");
  }
}

async function changedPaths(project: Project, from: string, to: string, inspectBlobs = false, reviewed?: Plan) {
  const raw = split((await gitCommand(project, ["diff", "--raw", "--no-abbrev", "-z", "--no-renames", "--no-ext-diff", from, to, "--"])).stdout);
  if (!raw.length || raw.length % 2 !== 0) throw new BridgeError("Unexpected Git change list.");
  const budget = projectBudgets(project);
  enforceBudget(raw.length / 2, budget.outgoingChanges, "git_changed_paths");
  const receipts = new Map(reviewed?.contents?.map(file => [file.path, file]));
  const paths: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const match = /^:(000000|100644|100755) (000000|100644|100755) [a-f0-9]+ ([a-f0-9]+) [AMD]$/.exec(raw[i]);
    const path = safePath(raw[i + 1]);
    const receipt = receipts.get(path);
    const currentAllows = structuralTextAllowed(project, path, true) ||
      (receipt && (binaryAllowed(project, path, true) ||
        (project.workflowWriteFiles.includes(path) && !isArchivedPath(project, path)) ||
        (receipt.checksum === null && !!project.directEngineering?.allowDelete && !isProjectReadOnlyFile(project, path))));
    if (isProjectReadOnlyRoot(project, path) || !match || !(inspectBlobs ? currentAllows : allowsFile(project, path, true))) throw new BridgeError("A Git change is outside the allowed regular files: " + path);
    if (inspectBlobs && match[2] !== "000000") {
      const binary = !!receipt && binaryAllowed(project, path, true);
      const bytes = await readGitBlob(project, match[3], path, binary ? budget.binaryFileBytes : budget.fileBytes);
      if (binary) validateFreedomMedia(project, path, bytes);
      else requireStructuralText(project, path, bytes);
      if (receipt?.mode && hash(bytes) !== receipt.checksum) throw new BridgeError("Outgoing bytes differ from the selected commit receipt.");
    }
    paths.push(path);
  }
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw new BridgeError("Git change paths collide by case.");
  return paths.sort();
}

async function outgoingCommits(project: Project, base: string, head: string) {
  const budget = projectBudgets(project);
  const commits = (await gitCommand(project, ["rev-list", "--reverse", "--max-count=" + (budget.outgoingCommits + 1), head, "^" + base])).stdout.trim().split(/\r?\n/);
  enforceBudget(commits.length, budget.outgoingCommits, "git_outgoing_commits");
  if (!commits.every(oid => oidPattern.test(oid))) throw new BridgeError("Invalid outgoing commit range.");
  const touched = new Set<string>();
  let previous = base, changes = 0;
  for (const commit of commits) {
    const lineage = (await gitCommand(project, ["rev-list", "--parents", "-n", "1", commit])).stdout.trim();
    if (lineage !== commit + " " + previous) throw new BridgeError("Publishing requires a reviewed linear commit range.");
    const saved = database().prepare("SELECT id FROM git_actions WHERE project=? AND state='completed' AND json_extract(result,'$.head')=? AND json_extract(plan,'$.action.kind')='commit' ORDER BY updated DESC LIMIT 1").get(project.id, commit);
    const candidate = saved && journal(String(saved.id)).plan;
    const reviewed = candidate && samePath(candidate.root, project.root) && candidate.action.expectedHead === previous ? candidate : undefined;
    const files = await changedPaths(project, previous, commit, true, reviewed);
    if (reviewed && JSON.stringify(reviewed.paths) !== JSON.stringify(files)) throw new BridgeError("Outgoing change set differs from its commit receipt.");
    enforceBudget(changes += files.length, budget.outgoingChanges, "git_outgoing_changes");
    for (const path of files) touched.add(path);
    previous = commit;
  }
  if (previous !== head) throw new BridgeError("Outgoing range does not reach the authorized HEAD.");
  return { commits, paths: [...touched].sort() };
}

async function selectedFiles(project: Project, paths: string[], head: string, operationIds: string[] | undefined) {
  const receipts = structuralCommitReceipts(project, head, operationIds);
  const flags = new Set(split((await gitCommand(project, ["ls-files", "-v", "-z"])).stdout));
  const index = new Map(split((await gitCommand(project, ["ls-files", "--stage", "-z"])).stdout)
    .map(entry => { const [meta, path] = entry.split("\t"); return [path, meta.split(" ")[0]]; }));
  const staged = new Set(split((await gitCommand(project, ["diff", "--cached", "--no-renames", "--name-only", "-z", "--no-ext-diff", head])).stdout));
  const changes = new Set(split((await gitCommand(project, ["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"])).stdout)
    .map(entry => entry.slice(3)));
  const result: FileReceipt[] = [];
  const budget = projectBudgets(project);
  if (new Set(paths.map(path => path.toLowerCase())).size !== paths.length) throw new BridgeError("Selected Git paths collide or repeat.");
  for (const path of paths) {
    safePath(path);
    if (isProjectReadOnlyRoot(project,path)) throw new BridgeError("Git change targets a read-only project path: " + path);
    const mode = index.get(path) ?? "100644";
    if (!changes.has(path) || staged.has(path) || (index.has(path) && !flags.has("H " + path)) || !["100644", "100755"].includes(mode)) {
      throw new BridgeError("Select changed ordinary files with no pre-existing staged changes: " + path);
    }
    const receipt = receipts.get(path);
    const ordinary = structuralTextAllowed(project, path, true);
    const binary = binaryAllowed(project, path, true);
    const workflow = project.workflowWriteFiles.includes(path) && !isArchivedPath(project, path) && receipt?.after != null;
    const deletion = await absent(join(project.root, path));
    if (deletion) {
      if (!index.has(path) || !project.directEngineering?.allowDelete ||
          (!ordinary && !binary && receipt?.after !== null) ||
          isProjectReadOnlyFile(project, path)) {
        throw new BridgeError("Deletion is outside project policy or lacks a structural receipt: " + path);
      }
      if (receipt?.after !== null) {
        const parent = join(project.root, path, "..");
        if (!samePath(await realpath(parent), parent)) throw new BridgeError("Linked paths are unavailable.");
      }
      result.push({ path, checksum: null, mode });
      continue;
    }
    if ((!ordinary && !binary && !workflow) || (!index.has(path) && !project.directEngineering?.allowCreate)) {
      throw new BridgeError("Git change is outside the current file policy: " + path);
    }
    const data = await readExactFile(project.root, path, binary ? budget.binaryFileBytes : budget.fileBytes);
    if (binary) validateFreedomMedia(project, path, data);
    else requireStructuralText(project, path, data);
    const checksum = hash(data);
    if ((operationIds && receipt && receipt.after !== checksum) || (workflow && receipt?.after !== checksum)) {
      throw new BridgeError("Working bytes differ from the structural receipt: " + path);
    }
    result.push({ path, checksum, mode });
  }
  return result;
}

async function buildPlan(projectId: string, action: GitAction) {
  const project = await pickProject(projectId, [], true);
  if (!project.directEngineering) throw new BridgeError("Direct engineering is disabled.");
  const git = await requireGitWrite(project, action.expectedHead);
  if (!git.branch) throw new BridgeError("Expected an authorized branch.");
  const plan: Plan = { projectId, root: project.root, branch: git.branch, action, paths: [] };
  if (action.kind === "commit") {
    await requireIdleGit(project, git.metadata);
    if (redact(action.message) !== action.message) throw new BridgeError("Commit message appears to contain sensitive data.");
    plan.index = await regularIndex(git.metadata);
    plan.contents = await selectedFiles(project, action.paths, git.head, action.operationIds);
    plan.paths = action.paths;
  } else {
    const remote = await checkedRemote(project);
    plan.remote = remote;
    if (action.kind === "pull") {
      await requireIdleGit(project, git.metadata);
      plan.index = await regularIndex(git.metadata);
      const status = await gitCommand(project, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
      if (status.stdout) throw new BridgeError("Fast-forward requires a clean working tree and index, including untracked files.");
      const ref = "refs/remotes/" + remote.name + "/" + git.branch;
      plan.tracking = (await gitCommand(project, ["rev-parse", "--verify", ref])).stdout.trim();
      if (plan.tracking !== action.expectedTrackingHead) throw new BridgeError("Fetched branch changed. Refresh the preview.");
      await fastForward(project, git.head, plan.tracking);
      plan.paths = await changedPaths(project, git.head, plan.tracking);
      const flags = split((await gitCommand(project, ["ls-files", "-v", "-z", "--", ...plan.paths])).stdout);
      if (flags.some(entry => !entry.startsWith("H "))) throw new BridgeError("A changed path has special index flags.");
    } else {
      const push = (await gitCommand(project, ["remote", "get-url", "--push", "--all", remote.name])).stdout.trim();
      if (push !== remote.httpsUrl) throw new BridgeError("The active push URL differs from the pinned HTTPS remote.");
      plan.remoteHead = await remoteHead(project, remote, git.branch);
      await fastForward(project, plan.remoteHead, git.head);
      const outgoing = await outgoingCommits(project, plan.remoteHead, git.head);
      plan.paths = outgoing.paths;
      plan.commits = outgoing.commits;
    }
  }
  return { project, git, plan };
}

export async function previewGitAction(projectId: string, action: GitAction) {
  if (action.kind === "commit") action = { ...action, paths: [...action.paths].sort(), operationIds: action.operationIds?.slice().sort() };
  const { project, plan } = await buildPlan(projectId, action);
  const encoded = JSON.stringify(plan), id = randomUUID(), checksum = hash(encoded), time = Date.now(), expires = time + 15 * 60_000;
  database().prepare("DELETE FROM git_actions WHERE state IN ('preview','approved') AND expires<?").run(time);
  if (Number(database().prepare("SELECT count(*) AS n FROM git_actions").get()?.n) >= 2000) throw new BridgeError("Git action history limit reached.");
  database().prepare("INSERT INTO git_actions(id,project,root,plan,checksum,state,expires,updated) VALUES(?,?,?,?,?,'preview',?,?)")
    .run(id, projectId, plan.root, encoded, checksum, expires, time);
  return { actionId: id, checksum, status: "preview", projectId, kind: action.kind, branch: plan.branch,
    expectedHead: action.expectedHead, targetHead: plan.tracking, remoteHead: plan.remoteHead, remote: plan.remote?.name,
    paths: plan.paths.slice(0, 150), totalPaths: plan.paths.length, commits: plan.commits, selectedFiles: plan.contents?.slice(0, 150), message: action.kind === "commit" ? action.message : undefined,
    localApprovalRequired: action.kind === "push" && !project.trustedDeveloper,
    explicitConfirmationRequired: action.kind === "push", expiresAt: new Date(expires).toISOString() };
}

export async function approveGitPush(id: string, checksum: string) {
  const { row, plan } = journal(id);
  if (plan.action.kind !== "push" || row.checksum !== checksum || row.expires <= Date.now()) throw new BridgeError("Push preview has changed or expired.");
  const updated = database().prepare("UPDATE git_actions SET state='approved',updated=? WHERE id=? AND state='preview' AND expires>?")
    .run(Date.now(), id, Date.now());
  if (updated.changes !== 1) throw new BridgeError("Push preview can only be approved once.");
  return { actionId: id, status: "approved", projectId: plan.projectId, branch: plan.branch, head: plan.action.expectedHead };
}

function complete(id: string, state: string, result: object) {
  database().prepare("UPDATE git_actions SET state=?,pid=NULL,updated=?,result=? WHERE id=?")
    .run(state, Date.now(), JSON.stringify(result), id);
}

async function commitSelected(project: Project, plan: Plan, metadata: string, id: string) {
  if (plan.action.kind !== "commit") throw new BridgeError("A commit preview is required.");
  const index = join(metadata, "index"), lock = index + ".lock", commitIndex = join(metadata, "bridge-commit-" + id);
  const nextIndex = join(metadata, "bridge-index-" + id);
  const { expectedHead, message } = plan.action;
  let owned = false, advanced = false;
  try {
    const handle = await open(lock, "wx", 0o600).catch(() => { throw new BridgeError("The Git index is locked."); });
    owned = true;
    await handle.close();
    if (await regularIndex(metadata) !== plan.index) throw new BridgeError("The Git index changed.");
    if (JSON.stringify(await selectedFiles(project, plan.paths, expectedHead, plan.action.operationIds)) !== JSON.stringify(plan.contents)) throw new BridgeError("Selected bytes changed.");
    await copyFile(index, nextIndex);
    await gitCommand(project, ["read-tree", expectedHead], { index: commitIndex });
    const update: string[] = [];
    for (const file of plan.contents!) {
      if (file.checksum === null) {
        update.push("0 " + "0".repeat(expectedHead.length) + "\t" + file.path + "\0");
        continue;
      }
      const budget = projectBudgets(project);
      const limit = binaryAllowed(project, file.path, true) ? budget.binaryFileBytes : budget.fileBytes;
      const bytes = await readExactFile(project.root, file.path, limit);
      if (hash(bytes) !== file.checksum) throw new BridgeError("Selected bytes changed during staging: " + file.path);
      const oid = (await gitCommand(project, ["hash-object", "-w", "--stdin"], { input: bytes })).stdout.trim();
      const expectedOid = createHash(expectedHead.length === 64 ? "sha256" : "sha1")
        .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
      if (oid !== expectedOid) throw new BridgeError("Git did not write the reviewed bytes.");
      update.push(file.mode + " " + oid + "\t" + file.path + "\0");
    }
    for (const staging of [commitIndex, nextIndex]) {
      await gitCommand(project, ["update-index", "-z", "--index-info"], { index: staging, input: update.join("") });
    }
    const tree = (await gitCommand(project, ["write-tree"], { index: commitIndex })).stdout.trim();
    const actualPaths = split((await gitCommand(project, ["diff", "--no-renames", "--name-only", "-z", expectedHead, tree])).stdout).sort();
    if (JSON.stringify(actualPaths) !== JSON.stringify(plan.paths) ||
        JSON.stringify(await selectedFiles(project, plan.paths, expectedHead, plan.action.operationIds)) !== JSON.stringify(plan.contents)) {
      throw new BridgeError("Selected changes changed during staging.");
    }
    const commit = (await gitCommand(project, ["-c", "commit.gpgSign=false", "commit-tree", tree, "-p", expectedHead, "-F", "-"], { input: message + "\n" })).stdout.trim();
    if (!oidPattern.test(commit)) throw new BridgeError("Git did not return a new commit ID.");
    const refreshed = await requireGitWrite(project, expectedHead);
    if (refreshed.branch !== plan.branch) throw new BridgeError("The authorized branch changed.");
    await copyFile(nextIndex, lock);
    await gitCommand(project, ["update-ref", "-m", "Codex Bridge selected commit", "refs/heads/" + plan.branch, commit, expectedHead]);
    advanced = true;
    await rename(lock, index);
    owned = false;
    return commit;
  } finally {
    if (owned && !advanced) await unlink(lock).catch(() => {});
    await unlink(commitIndex).catch(() => {});
    if (!advanced || !owned) await unlink(nextIndex).catch(() => {});
  }
}

export async function applyGitAction(id: string, checksum: string, confirmPush = false) {
  const { row, plan } = journal(id);
  const trustedPush = plan.action.kind === "push" && confirmPush && row.state === "preview";
  const expected = plan.action.kind === "push" && !trustedPush ? "approved" : "preview";
  if (row.checksum !== checksum || row.expires <= Date.now() || row.state !== expected) throw new BridgeError("Git preview expired, was used, or requires local approval.");
  const fresh = await buildPlan(row.project, plan.action);
  if (trustedPush && !fresh.project.trustedDeveloper) throw new BridgeError("Trusted Developer publication permission is unavailable.");
  if (hash(JSON.stringify(fresh.plan)) !== checksum) throw new BridgeError("Git preview is stale.");
  transaction(() => {
    canReserve(fresh.project.root);
    if (database().prepare("UPDATE git_actions SET state='running',pid=?,updated=? WHERE id=? AND state=? AND expires>?")
      .run(process.pid, Date.now(), id, expected, Date.now()).changes !== 1) throw new BridgeError("This Git preview was already consumed.");
  });
  const { project, git } = fresh;
  let started = false;
  try {
    const verify = await buildPlan(row.project, plan.action);
    if (trustedPush && !verify.project.trustedDeveloper) throw new BridgeError("Trusted Developer publication permission was revoked.");
    if (hash(JSON.stringify(verify.plan)) !== checksum) throw new BridgeError("Git preview changed after reserving the operation.");
    let head: string;
    if (plan.action.kind === "commit") {
      started = true;
      head = await commitSelected(project, plan, git.metadata, id);
    } else if (plan.action.kind === "pull") {
      started = true;
      await gitCommand(project, ["merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", plan.tracking!]);
      head = (await gitTarget(project)).head;
      if (head !== plan.tracking) throw new BridgeError("Git did not reach the previewed fetched revision.");
    } else {
      const ref = "refs/heads/" + plan.branch;
      started = true;
      await gitCommand(project, ["push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no",
        "--force-with-lease=" + ref + ":" + plan.remoteHead, plan.remote!.httpsUrl, plan.action.expectedHead + ":" + ref], { network: true });
      head = await remoteHead(project, plan.remote!, plan.branch);
      if (head !== plan.action.expectedHead) throw new BridgeError("The remote did not confirm the previewed HEAD.");
    }
    const result = { actionId: id, status: "completed", kind: plan.action.kind, head, authorization: expected === "approved" ? "owner_local_approval" : "local_project_policy" };
    complete(id, "completed", result);
    return result;
  } catch (error) {
    const observed = started ? await gitTarget(project).catch(() => null) : null;
    const needsReview = started && (plan.action.kind !== "commit" || observed?.head !== plan.action.expectedHead);
    complete(id, needsReview ? "recovery_required" : "failed", { head: observed?.head ?? null });
    if (needsReview) throw new BridgeError("Git did not confirm completion. Inspect the action and repository before retrying.");
    throw error;
  }
}

function processAlive(pid: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export async function resolveGitAction(id: string, observedHead: string) {
  const { row, plan } = journal(id);
  if (!["running", "recovery_required"].includes(row.state) || processAlive(row.pid)) throw new BridgeError("This Git action is not available for local recovery.");
  const project = await pickProject(row.project, [], true);
  if (!samePath(project.root, row.root)) throw new BridgeError("Project root changed.");
  const git = await requireGitWrite(project, observedHead);
  if (git.branch !== plan.branch) throw new BridgeError("The Git branch has changed.");
  await requireIdleGit(project, git.metadata);
  await regularIndex(git.metadata);
  const lock = await lstat(join(git.metadata, "index.lock")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (lock) throw new BridgeError("The Git index lock must be inspected locally before recording recovery.");
  const published = plan.action.kind === "push"
    ? await remoteHead(project, await checkedRemote(project), plan.branch) : undefined;
  const recoveryAuditSource = "owner_local_recovery";
  complete(id, "reviewed", { observedHead, remoteHead: published, authorization: recoveryAuditSource });
  return { actionId: id, status: "reviewed", observedHead, remoteHead: published };
}

export async function gitActionStatus(id: string, offset = 0, limit = 150) {
  const { row, plan } = journal(id);
  const project = await pickProject(row.project, []);
  if (!samePath(project.root, row.root)) throw new BridgeError("Project root changed.");
  return { actionId: id, projectId: row.project, kind: plan.action.kind, state: row.state, expectedHead: plan.action.expectedHead,
    interrupted: row.state === "running" && !processAlive(row.pid), targetHead: plan.tracking,
    remoteHead: plan.remoteHead, branch: plan.branch, totalPaths: plan.paths.length, paths: plan.paths.slice(offset, offset + limit),
    selectedFiles: plan.contents?.slice(offset, offset + limit),
    nextOffset: offset + limit < plan.paths.length ? offset + limit : null, result: row.result ? JSON.parse(row.result) : null };
}
