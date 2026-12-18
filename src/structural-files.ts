import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { allowsEngineeringFile, allowsFile, BridgeError, ContentPolicyError, enforceBudget, checkedDirectory, isArchivedPath, isProjectReadOnlyFile, freedomMediaPath, projectEngineeringEnabled, projectBudgets, projectFileLimit, requireSafeText, safePath, samePath, type Project } from "./projects.js";

export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const absent = async (path: string) => await lstat(path).then(() => false, (err: NodeJS.ErrnoException) => {
  if (err.code === "ENOENT") return true;
  throw err;
});

export async function readExactFile(root: string, path: string, maxBytes: number) {
  return readPhysicalFile(join(root, safePath(path)), maxBytes, path);
}

// The caller supplies an authorized absolute name. Project-relative inputs
// always enter through readExactFile and its path policy above.
export async function readPhysicalFile(absolute: string, maxBytes: number, label: string) {
  const old = await lstat(absolute);
  if (old.isSymbolicLink() || !samePath(await realpath(absolute), absolute))
    throw new ContentPolicyError({code: "linked_path", rule: "physical_file", path: label});
  if (!old.isFile()) throw new ContentPolicyError({code: "not_regular_file", rule: "physical_file", path: label});
  if (old.nlink !== 1) throw new ContentPolicyError({code: "hardlinked_file", rule: "physical_file", path: label});
  enforceBudget(old.size, maxBytes, "physical_file_bytes", label);
  const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== old.ino || opened.dev !== old.dev ||
        opened.size !== old.size || opened.mtimeMs !== old.mtimeMs) throw new BridgeError("File changed before opening.");
    const buffer = Buffer.alloc(old.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = await file.read(buffer, length, buffer.length - length, length);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    const current = await lstat(absolute);
    if (length !== old.size || current.ino !== old.ino || current.dev !== old.dev || current.nlink !== 1 ||
        current.size !== old.size || current.mtimeMs !== old.mtimeMs || !samePath(await realpath(absolute), absolute)) {
      throw new BridgeError("File changed during capture.");
    }
    return buffer.subarray(0, length);
  } finally { await file.close(); }
}

export function binaryAllowed(project: Project, path: string, write = false) {
  return !isArchivedPath(project, path) && (project.binaryResources.includes(safePath(path)) || freedomMediaPath(project, path)) &&
    (!write || !isProjectReadOnlyFile(project,path));
}

export function engineeringResourceAllowed(project: Project, path: string, write = false) {
  return project.trustedDeveloper && binaryAllowed(project,path,write) &&
    (!projectEngineeringEnabled(project) || allowsEngineeringFile(project,path,write));
}

export function structuralTextAllowed(project: Project, path: string, write = false) {
  const valid = safePath(path);
  if (write && isProjectReadOnlyFile(project,path)) return false;
  return allowsFile(project, path, write) || (!isArchivedPath(project, path) && !valid.startsWith(".github/") &&
    project.structuralTextFiles.includes(valid));
}

export function validateFreedomMedia(project: Project, path: string, data: Buffer) {
  if (!freedomMediaPath(project, path) || project.binaryResources.includes(path)) return;
  const ext = path.split(".").at(-1)?.toLowerCase();
  const tag = data.toString("latin1", 0, 12);
  const isMedia = ext === "png" ? data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : ext === "jpg" || ext === "jpeg" ? data[0] === 255 && data[1] === 216 && data[2] === 255
    : ext === "gif" ? /^GIF8[79]a/.test(tag)
    : ext === "webp" ? tag.startsWith("RIFF") && tag.endsWith("WEBP")
    : ext === "ico" ? data.length >= 6 && data.readUInt32LE(0) === 0x00010000
    : ext === "woff" ? tag.startsWith("wOFF")
    : ext === "woff2" ? tag.startsWith("wOF2")
    : ext === "otf" ? tag.startsWith("OTTO")
    : ext === "ttf" && data.length >= 4 && data.readUInt32BE(0) === 0x00010000;
  if (!isMedia) throw new BridgeError("Project resource header does not match its file type: " + path);
}

export async function approvedStructuralFile(project: Project, path: string, write = false) {
  if (binaryAllowed(project, path, write)) {
    const bytes = await readExactFile(project.root, path, projectBudgets(project).binaryFileBytes);
    validateFreedomMedia(project, path, bytes);
    return bytes;
  }
  if (!structuralTextAllowed(project, path, write)) throw new BridgeError("File is outside the structural policy: " + path);
  const bytes = await readExactFile(project.root, path, projectFileLimit(project));
  requireStructuralText(project, path, bytes);
  return bytes;
}

export function requireStructuralText(project: Project, path: string, bytes: Buffer) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new BridgeError("Structural source is not UTF-8: " + path); }
  if (bytes.includes(0)) throw new BridgeError("Structural source contains binary data: " + path);
  requireSafeText(text, path, projectFileLimit(project), project);
}

export async function listTree(root: string, path: string) {
  const files: string[] = [], directories: string[] = [];
  async function visit(name: string, level: number) {
    if (level > 30 || files.length + directories.length > 1500) throw new BridgeError("Tree exceeds structural operation limits.");
    const absolute = await checkedDirectory(root, name);
    directories.push(name);
    const directory = await opendir(absolute);
    for await (const entry of directory) {
      const child = safePath(name + "/" + entry.name);
      if (entry.isDirectory()) await visit(child, level + 1);
      else if (entry.isFile()) files.push(child);
      else throw new BridgeError("Tree includes a link or unsupported filesystem entry: " + child);
      if (files.length + directories.length > 1500) throw new BridgeError("Tree exceeds structural operation limits.");
    }
  }
  await visit(path, 0);
  return { files: files.sort(), directories: directories.sort() };
}
