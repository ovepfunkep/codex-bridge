import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { allowsFile, BridgeError, checkedDirectory, isArchivedPath, requireSafeText, safePath, samePath, type Project } from "./projects.js";

export const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const absent = async (path: string) => await lstat(path).then(() => false, (err: NodeJS.ErrnoException) => {
  if (err.code === "ENOENT") return true;
  throw err;
});

export async function readExactFile(root: string, path: string, maxBytes: number) {
  const absolute = join(root, safePath(path));
  const old = await lstat(absolute);
  if (!old.isFile() || old.nlink !== 1 || old.size > maxBytes || !samePath(await realpath(absolute), absolute)) {
    throw new BridgeError("Linked, oversized or non-regular file: " + path);
  }
  const file = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  return !isArchivedPath(project, path) && project.binaryResources.includes(safePath(path)) &&
    (!write || !project.readOnlyFiles.some(item => (process.platform === "win32" ? item.toLowerCase() : item) === key));
}

export function structuralTextAllowed(project: Project, path: string, write = false) {
  const valid = safePath(path);
  const readonly = project.readOnlyFiles.some(item => process.platform === "win32" ? item.toLowerCase() === path.toLowerCase() : item === path);
  return allowsFile(project, path, write) || (!isArchivedPath(project, path) && !valid.startsWith(".github/") &&
    (!write || !readonly) && project.structuralTextFiles.includes(valid));
}

export async function approvedStructuralFile(project: Project, path: string, write = false) {
  if (binaryAllowed(project, path, write)) return readExactFile(project.root, path, 4 * 1024 * 1024);
  if (!structuralTextAllowed(project, path, write)) throw new BridgeError("File is outside the structural policy: " + path);
  const bytes = await readExactFile(project.root, path, 128 * 1024);
  requireStructuralText(project, path, bytes);
  return bytes;
}

export function requireStructuralText(project: Project, path: string, bytes: Buffer) {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new BridgeError("Structural source is not UTF-8: " + path); }
  if (bytes.includes(0)) throw new BridgeError("Structural source contains binary data: " + path);
  requireSafeText(text, path, 128 * 1024, project);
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
