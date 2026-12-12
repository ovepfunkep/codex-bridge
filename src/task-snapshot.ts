import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, opendir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkpointBlobLimit, saveCheckpointBlob, type BlobRef } from "./checkpoint-blobs.js";
import { binaryAllowed, engineeringResourceAllowed, readExactFile, sha, validateFreedomMedia } from "./structural-files.js";
import { inputDirectory } from "./task-inputs.js";
import { verifyEngineeringPaths, verifyIsolatedChange, verifyIsolatedWritePlan, withinIsolatedWritePlan, type IsolatedWritePlan } from "./isolated-dependencies.js";
import { allowsEngineeringFile, allowsFile, allowsTaskDirectory, approvedTaskFixtures, BridgeError, ContentPolicyError, checkedRoot, engineeringReadOnlyFile, gitExecutable, isProjectReadOnlyFile, ordinaryEngineeringPath, projectFileLimit, readText, requireSafeText, safePath, redact, stateRoot, writeFiles, type Project } from "./projects.js";

export const snapshotLimit = 512 * 1024;
export const checksum = (text: string) => createHash("sha256").update(text).digest("hex");
type Change = { path: string; before: string | null; after: string | null };
type Omission = { path: string; reason: string; recovery: string; beforeSha256?: string; afterSha256?: string };
type ResourceChange = { path: string; before: BlobRef | null; after: BlobRef | null };
export type TaskSnapshot = { changes: Change[]; resources?: ResourceChange[]; omitted: number; omissions?: Omission[] };
export const fileHash = (text: string | null) => text === null ? null : checksum(text);

async function npmLogCache(root: string) {
  // Only ignore recognisable npm diagnostics. Unknown contents stay a protected omission.
  try {
    let logs = 0;
    for await (const entry of await opendir(await checkedRoot(root))) {
      const path=join(root,entry.name);
      if (entry.name==="_update-notifier-last-checked") {
        const stat=await lstat(path);
        if (!stat.isFile() || stat.nlink!==1 || stat.size!==0) return false;
        continue;
      }
      if (entry.name!=="_logs" || !entry.isDirectory()) return false;
      for await (const log of await opendir(await checkedRoot(path))) {
        if (++logs>128 || !log.isFile() || !/^\d{4}-\d{2}-\d{2}T\d{2}_\d{2}_\d{2}_\d{3}Z-debug-\d+\.log$/.test(log.name))
          return false;
        const file=join(path,log.name);
        const stat=await lstat(file);
        if (!stat.isFile() || stat.nlink!==1) return false;
        const handle=await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const opened=await handle.stat();
          if (!opened.isFile() || opened.nlink!==1 || stat.ino!==opened.ino || stat.dev!==opened.dev) return false;
          const header=Buffer.alloc(1024);
          const {bytesRead}=await handle.read(header,0,header.length,0);
          if (!/^0 verbose cli [^\r\n]+\r?\n1 info using npm@\d+\.\d+\.\d+[^\r\n]*\r?\n2 info using node@v\d+\.\d+\.\d+/m.test(header.toString("utf8",0,bytesRead)))
            return false;
        } finally { await handle.close(); }
      }
    }
    return logs>0;
  } catch { return false; }
}

async function file(root: string, path: string, project: Project, write: boolean, allows: typeof allowsFile) {
  if (!allows(project, safePath(path), write)) throw new BridgeError("path_policy");
  const text = await readText(root, path, projectFileLimit(project)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text !== null) requireSafeText(text, path, projectFileLimit(project), project);
  return text;
}

export async function captureSnapshot(beforeRoot: string, afterRoot: string, paths: string[], project: Project, hasTaskInputs = false,
    plan?: IsolatedWritePlan): Promise<TaskSnapshot> {
  await checkedRoot(beforeRoot);
  await checkedRoot(afterRoot);
  if (plan) verifyIsolatedWritePlan(project,plan);
  const omissions: Omission[] = [];
  const omit = (path: string, reason: string, recovery: string) => omissions.push({ path: redact(path), reason, recovery });
  const selected = new Set(paths);
  const candidates = new Set(paths);
  const allows = plan?.projectEngineering ? allowsEngineeringFile : allowsFile;
  const allowsDirectory = plan?.projectEngineering ? ordinaryEngineeringPath : allowsTaskDirectory;
  const readOnly = plan?.projectEngineering ? engineeringReadOnlyFile : isProjectReadOnlyFile;
  const directories = new Set<string>();
  const spelling = new Map<string,string>();
  for (const path of [...paths,...(plan?.writeDirectories ?? [])]) {
    for (let parent = path; parent.includes("/");) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      directories.add(parent);
    }
  }
  const acceptNew = plan?.projectEngineering || (!!(project.freedomMode || project.trustedDeveloper) && !!project.directEngineering?.allowCreate);
  const resourceAllowed = (path: string) => plan?.projectEngineering ? engineeringResourceAllowed(project,path,true) :
    project.trustedDeveloper && binaryAllowed(project, path, true);
  const approvedFixtures = acceptNew ? approvedTaskFixtures(project) : [];
  let entries = 0;
  async function visit(relative: string) {
    const dir = await opendir(await checkedRoot(join(afterRoot, relative)));
    for await (const entry of dir) {
      if (++entries > (plan?.projectEngineering ? 20000 : project.freedomMode ? Infinity : 400))
        throw new BridgeError("Task snapshot exceeds its entry limit.");
      const path = relative ? relative + "/" + entry.name : entry.name;
      if (hasTaskInputs && path === inputDirectory) continue;
      if (plan?.projectEngineering || plan?.outputRoots.length) {
        const key = path.toLowerCase();
        const prior = spelling.get(key);
        if (prior && prior !== path) {
          omit(path,"ambiguous_path","Use distinct, canonical paths in the retained checkout.");
          continue;
        }
        spelling.set(key,path);
      }
      try { safePath(path); }
      catch {
        if (entry.isDirectory() && /^\.npm(?:-[a-z0-9]+)*-cache$/i.test(entry.name) &&
            await npmLogCache(join(afterRoot,path))) continue;
        omit(path, "protected_path", "Review the retained task checkout locally. Move intended ordinary files to permitted paths.");
        continue;
      }
      if (readOnly(project,path) && !directories.has(path) && !selected.has(path)) {
        omit(path, "read_only_dependency_changed", "Use a fresh task checkout. Protected dependencies cannot be integrated.");
        continue;
      }
      const inScope = !plan || withinIsolatedWritePlan(plan,path);
      if (entry.isDirectory()) {
        if (directories.has(path) || plan?.writeDirectories?.includes(path) || (inScope && acceptNew && (allowsDirectory(project, path) ||
            approvedFixtures.some(fixture => fixture.startsWith(path + "/"))))) {
          try { await visit(path); }
          catch (error) {
            if (!project.freedomMode) throw error;
            omit(path, "directory_unavailable", "Inspect the retained task checkout locally for links, access restrictions, or concurrent changes.");
          }
        } else {
          omit(path, acceptNew ? "protected_directory" : "new_directory_outside_scope",
            "Review the retained checkout locally and recover intended files under the owner-authorized policy.");
        }
      } else if (entry.isFile() && (selected.has(path) || (inScope && acceptNew && (allows(project, path, true) || resourceAllowed(path))))) {
        candidates.add(path);
      } else {
        omit(path, entry.isFile() ? "outside_text_or_creation_policy" : "unsupported_entry",
          "Inspect the retained checkout locally. Use an approved text path or the separate structural resource workflow.");
      }
    }
  }
  await visit("");
  if (plan?.projectEngineering) {
    try {
      await verifyEngineeringPaths(beforeRoot,paths);
      await verifyEngineeringPaths(afterRoot,candidates);
    } catch {
      omit(".", "unsafe_engineering_path", "Check the retained checkout for linked, non-canonical or unavailable files.");
      return {changes:[],omitted:omissions.length,omissions};
    }
  }
  const changes: Change[] = [];
  const resources: ResourceChange[] = [];
  let resourceBytes = 0;
  const readResource = async (root: string, path: string) => {
    const bytes = await readExactFile(root, path, checkpointBlobLimit).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (bytes) validateFreedomMedia(project, path, bytes);
    return bytes;
  };
  let beforeBytes = 0, afterBytes = 0;
  const budget = project.freedomMode?.snapshotBytes ?? snapshotLimit;
  for (const path of [...paths, ...[...candidates].filter(path => !selected.has(path)).sort()]) {
    if (readOnly(project,path)) {
      try {
        const original = await file(beforeRoot,path,project,false,allows);
        if (original !== null && original === await file(afterRoot,path,project,false,allows)) continue;
      } catch { /* Report the path without returning protected bytes. */ }
      omit(path, "read_only_dependency_changed", "Use a fresh task checkout. Protected dependencies cannot be integrated.");
      continue;
    }
    if (resourceAllowed(path)) {
      try {
        const before = await readResource(beforeRoot, path);
        const after = await readResource(afterRoot, path);
        if ((before ? sha(before) : null) === (after ? sha(after) : null)) continue;
        if (plan) verifyIsolatedChange(project,plan,path,!before,!after);
        const size = (before?.length ?? 0) + (after?.length ?? 0);
        if (resourceBytes + size > 4 * checkpointBlobLimit) {
          omit(path, "checkpoint_resource_budget", "Keep the retained checkout and recover resources in a smaller batch.");
          continue;
        }
        resources.push({ path, before: before && await saveCheckpointBlob(before), after: after && await saveCheckpointBlob(after) });
        resourceBytes += size;
      } catch {
        omit(path, "checkpoint_resource_unavailable", "Inspect resource format, size and links in the retained checkout before recapture.");
      }
      continue;
    }
    let before, after;
    try {
      before = await file(beforeRoot, path, project,true,allows);
      after = await file(afterRoot, path, project,true,allows);
      if (after !== await file(afterRoot, path, project,true,allows)) {
        omit(path, "file_changed_during_capture", "Wait for the task to finish writing, then recapture the retained checkout.");
        continue;
      }
    } catch (error) {
      const reason = error instanceof ContentPolicyError ? error.diagnostic.code : "read_or_path_policy";
      omit(path, reason, "Inspect the retained checkout locally and fix the reported file policy before recapture.");
      continue;
    }
    const beforeSize = Buffer.byteLength(before ?? ""), afterSize = Buffer.byteLength(after ?? "");
    if (beforeBytes + beforeSize > budget || afterBytes + afterSize > budget) {
      omit(path, "snapshot_byte_budget", "Increase the owner-configured snapshot budget or recover selected files locally.");
      continue;
    }
    beforeBytes += beforeSize;
    afterBytes += afterSize;
    if (before !== after) {
      try {
        if (plan) verifyIsolatedChange(project,plan,path,before === null,after === null);
        changes.push({ path, before, after });
      } catch {
        omit(path, "outside_isolated_write_scope", "Use the declared output scope and owner-permitted file operations.");
      }
    }
  }
  return { changes, ...(resources.length ? { resources } : {}), omitted: omissions.length, ...(omissions.length ? { omissions } : {}) };
}

export function verifySnapshot(snapshot: TaskSnapshot, project: Project, plan?: IsolatedWritePlan) {
  if (plan) verifyIsolatedWritePlan(project,plan);
  const allows = plan?.projectEngineering ? allowsEngineeringFile : allowsFile;
  for (const { path, before, after } of snapshot.changes) {
    if (!allows(project, safePath(path), true)) throw new BridgeError("Task file permission changed.");
    if (plan) verifyIsolatedChange(project,plan,path,before === null,after === null);
    for (const text of [before, after]) if (text !== null) requireSafeText(text, path, projectFileLimit(project), project);
  }
  for (const { path, before, after } of snapshot.resources ?? []) {
    if (!(plan?.projectEngineering ? engineeringResourceAllowed(project,path,true) :
      project.trustedDeveloper && binaryAllowed(project,path,true))) throw new BridgeError("Task resource permission changed.");
    if (plan) verifyIsolatedChange(project,plan,path,!before,!after);
  }
}

export function snapshotFiles(snapshot: TaskSnapshot) {
  const text = snapshot.changes.map(({ path, before, after }) => ({
    path, beforeSha256: fileHash(before), afterSha256: fileHash(after),
    status: before === null ? "added" : after === null ? "deleted" : "modified",
  }));
  return [...text, ...(snapshot.resources ?? []).map(({ path, before, after }) => ({
    path, beforeSha256: before?.sha256 ?? null, afterSha256: after?.sha256 ?? null,
    status: !before ? "added" : !after ? "deleted" : "modified",
    binary: true, beforeBytes: before?.bytes ?? null, afterBytes: after?.bytes ?? null,
  }))];
}

export async function snapshotDiff(id: string, snapshot: TaskSnapshot, path?: string) {
  const changes = path === undefined ? snapshot.changes : snapshot.changes.filter(change => change.path === path);
  if (path !== undefined && !changes.length) throw new BridgeError("File is outside this saved task diff.");
  if (!changes.length) return "";
  const root = await checkedRoot(stateRoot);
  const cwd = await mkdtemp(join(root, "task-diff-"));
  const after = "after-" + id;
  try {
    await writeFiles(join(cwd, "before"), new Map(changes.flatMap(c => c.before === null ? [] : [[c.path, c.before]])));
    await writeFiles(join(cwd, after), new Map(changes.flatMap(c => c.after === null ? [] : [[c.path, c.after]])));
    const git = await gitExecutable();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|temp|tmp|home|userprofile|localappdata)$/i.test(key)));
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_CEILING_DIRECTORIES = root;
    env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
    return await new Promise<string>((resolve, reject) => {
      execFile(git, ["--no-pager", "-c", "core.quotePath=false", "diff", "--no-index", "--no-ext-diff",
        "--no-textconv", "--no-color", "--no-renames", "--", "before", after],
      { cwd, env, timeout: 5000, maxBuffer: Math.max(8 * 1024 * 1024, changes.reduce((sum, file) => sum + Buffer.byteLength(file.before ?? "") + Buffer.byteLength(file.after ?? ""), 0) * 3), windowsHide: true },
      (error, stdout, stderr) => {
        if (!error || (error.code === 1 && !stderr)) resolve(stdout);
        else reject(new BridgeError("Git could not generate the saved task diff."));
      });
    });
  } finally {
    if (dirname(cwd) === root) await rm(await checkedRoot(cwd), { recursive: true, force: true });
  }
}

