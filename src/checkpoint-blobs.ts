import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BridgeError, checkedRoot, stateRoot } from "./projects.js";
import { readExactFile, sha } from "./structural-files.js";

export type BlobRef = { sha256: string; bytes: number };
export const checkpointBlobLimit = 32 * 1024 * 1024;
const directory = join(stateRoot, "checkpoint-blobs");

export async function readCheckpointBlob(ref: BlobRef) {
  if (!/^[a-f0-9]{64}$/.test(ref.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || ref.bytes > checkpointBlobLimit) {
    throw new BridgeError("Invalid checkpoint resource reference.");
  }
  const content = await readExactFile(await checkedRoot(directory), ref.sha256, ref.bytes);
  if (content.length !== ref.bytes || sha(content) !== ref.sha256) throw new BridgeError("Checkpoint resource failed its SHA-256 check.");
  return content;
}

export async function saveCheckpointBlob(content: Buffer): Promise<BlobRef> {
  if (content.length > checkpointBlobLimit) throw new BridgeError("Checkpoint resource exceeds its byte limit.");
  const ref = { sha256: sha(content), bytes: content.length };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await checkedRoot(directory);
  try {
    await readCheckpointBlob(ref);
    return ref;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(root, "pending-" + randomUUID());
  await writeFile(temporary, content, { flag: "wx", mode: 0o600, flush: true });
  try {
    await rename(temporary, join(root, ref.sha256));
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  return ref;
}
