import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { BridgeError, pickProject, samePath, workspaceExportRoot } from "./projects.js";

export async function buildArtifacts(projectId: string, copy?: { path: string; checksum: string }) {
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
    let temporary: string | undefined;
    let output: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const stat = await source.stat();
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 || stat.size !== before.size) {
        throw new BridgeError("Artifact changed while opening.");
      }
      const sha = createHash("sha256");
      let received = 0;
      const root = copy ? await workspaceExportRoot() : undefined;
      if (root) {
        const pending = join(root, "pending-" + randomUUID() + ".tmp");
        output = await open(pending, "wx", 0o600);
        temporary = pending;
      }
      if (stat.size) {
        for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 })) {
          sha.update(chunk);
          received += chunk.length;
          if (output) {
            const buffer = Buffer.from(chunk);
            let offset = 0;
            while (offset < buffer.length) offset += (await output.write(buffer, offset, buffer.length - offset)).bytesWritten;
          }
        }
      }
      const checksum = sha.digest("hex");
      const after = await source.stat();
      if (received !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1 || !samePath(await realpath(target), target)) {
        throw new BridgeError("Artifact changed during access.");
      }
      let exportedFile;
      if (copy && root && temporary && output) {
        if (copy.checksum !== checksum) throw new BridgeError("Artifact checksum changed.");
        const current = await pickProject(projectId, []);
        if (!current.allowTasks || !current.buildArtifacts.includes(path)
          || !samePath(current.root, project.root) || !samePath(await workspaceExportRoot(), root)) throw new BridgeError("Artifact policy changed.");
        await output.close();
        output = undefined;
        exportedFile = "artifact-" + checksum.slice(0, 16) + "-" + basename(path);
        await link(temporary, join(root, exportedFile)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") throw new BridgeError("An export with this name already exists.");
          throw error;
        });
      }
      artifacts.push({ path, availability: "present", bytes: stat.size, checksum,
        createdAt: stat.birthtime.toISOString(), modifiedAt: stat.mtime.toISOString(), sourceRevision: null, exportedFile });
    } finally {
      await output?.close().catch(() => {});
      await source.close();
      if (temporary) await unlink(temporary).catch(() => {});
    }
  }
  return { projectId, artifacts, revisionEvidence: "not_recorded_by_external_build" };
}
