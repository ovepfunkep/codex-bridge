import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, opendir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { allowsFile, allowsTaskDirectory, approvedTaskFixtures, BridgeError, ContentPolicyError, checkedRoot, gitExecutable, projectFileLimit, readText, requireSafeText, safePath, redact, stateRoot, writeFiles, type Project } from "./projects.js";

export const snapshotLimit = 512 * 1024;
export const checksum = (text: string) => createHash("sha256").update(text).digest("hex");
type Change = { path: string; before: string | null; after: string | null };
type Omission = { path: string; reason: string; recovery: string; beforeSha256?: string; afterSha256?: string };
export type TaskSnapshot = { changes: Change[]; omitted: number; omissions?: Omission[] };
export const fileHash = (text: string | null) => text === null ? null : checksum(text);

async function file(root: string, path: string, project: Project) {
  if (!allowsFile(project, safePath(path), true)) throw new BridgeError("path_policy");
  const text = await readText(root, path, projectFileLimit(project)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (text !== null) requireSafeText(text, path, projectFileLimit(project), project);
  return text;
}

export async function captureSnapshot(beforeRoot: string, afterRoot: string, paths: string[], project: Project): Promise<TaskSnapshot> {
  await checkedRoot(beforeRoot);
  await checkedRoot(afterRoot);
  const omissions: Omission[] = [];
  const omit = (path: string, reason: string, recovery: string) => omissions.push({ path: redact(path), reason, recovery });
  const selected = new Set(paths);
  const candidates = new Set(paths);
  const directories = new Set<string>();
  for (const path of paths) {
    for (let parent = path; parent.includes("/");) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      directories.add(parent);
    }
  }
  const acceptNew = !!project.freedomMode && !!project.directEngineering?.allowCreate;
  const approvedFixtures = acceptNew ? approvedTaskFixtures(project) : [];
  let entries = 0;
  async function visit(relative: string) {
    const dir = await opendir(await checkedRoot(join(afterRoot, relative)));
    for await (const entry of dir) {
      if (!project.freedomMode && ++entries > 400) throw new BridgeError("Task snapshot exceeds its entry limit.");
      const path = relative ? relative + "/" + entry.name : entry.name;
      try { safePath(path); }
      catch { omit(path, "protected_path", "Review the retained task checkout locally. Move intended ordinary files to permitted paths."); continue; }
      if (entry.isDirectory()) {
        if (directories.has(path) || (acceptNew && (allowsTaskDirectory(project, path) ||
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
      } else if (entry.isFile() && (selected.has(path) || (acceptNew && allowsFile(project, path, true)))) {
        candidates.add(path);
      } else {
        omit(path, entry.isFile() ? "outside_text_or_creation_policy" : "unsupported_entry",
          "Inspect the retained checkout locally. Use an approved text path or the separate structural resource workflow.");
      }
    }
  }
  await visit("");
  const changes: Change[] = [];
  let beforeBytes = 0, afterBytes = 0;
  const budget = project.freedomMode?.snapshotBytes ?? snapshotLimit;
  for (const path of [...paths, ...[...candidates].filter(path => !selected.has(path)).sort()]) {
    let before, after;
    try {
      before = await file(beforeRoot, path, project);
      after = await file(afterRoot, path, project);
      if (after !== await file(afterRoot, path, project)) {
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
    if (before !== after) changes.push({ path, before, after });
  }
  return { changes, omitted: omissions.length, ...(omissions.length ? { omissions } : {}) };
}

export function verifySnapshot(snapshot: TaskSnapshot, project: Project) {
  for (const { path, before, after } of snapshot.changes) {
    if (!allowsFile(project, safePath(path), true)) throw new BridgeError("Task file permission changed.");
    for (const text of [before, after]) if (text !== null) requireSafeText(text, path, projectFileLimit(project), project);
  }
}

export function snapshotFiles(snapshot: TaskSnapshot) {
  return snapshot.changes.map(({ path, before, after }) => ({
    path, beforeSha256: fileHash(before), afterSha256: fileHash(after),
    status: before === null ? "added" : after === null ? "deleted" : "modified",
  }));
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
