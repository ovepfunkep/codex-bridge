import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { publishFile } from "./file-publication.js";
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
    try {
      const stat = await source.stat();
      if (stat.dev !== before.dev || stat.ino !== before.ino || stat.nlink !== 1 || stat.size !== before.size) {
        throw new BridgeError("Artifact changed while opening.");
      }
      async function capture(output?: FileHandle) {
        const sha = createHash("sha256");
        let received = 0;
        if (stat.size) {
          for await (const chunk of source.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 })) {
            sha.update(chunk);
            received += chunk.length;
            if (output) await output.writeFile(chunk);
          }
        }
        const after = await source.stat(), current = await lstat(target);
        if (received !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.nlink !== 1 ||
          current.dev !== stat.dev || current.ino !== stat.ino || !samePath(await realpath(target), target)) {
          throw new BridgeError("Artifact changed during access.");
        }
        return sha.digest("hex");
      }
      let checksum: string, exportedFile: string | undefined;
      if (copy) {
        const root = await workspaceExportRoot();
        checksum = copy.checksum;
        exportedFile = "artifact-" + checksum.slice(0, 16) + "-" + basename(path);
        await publishFile(join(root, exportedFile), async output => {
          if (await capture(output) !== checksum) throw new BridgeError("Artifact checksum changed.");
        }, checksum, { authorize: async () => {
          const current = await pickProject(projectId, []);
          if (!current.allowTasks || !current.buildArtifacts.includes(path)
            || !samePath(current.root, project.root) || !samePath(await workspaceExportRoot(), root)) throw new BridgeError("Artifact policy changed.");
        } }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") throw new BridgeError("An export with this name already exists.");
          throw error;
        });
      } else checksum = await capture();
      artifacts.push({ path, availability: "present", bytes: stat.size, checksum,
        createdAt: stat.birthtime.toISOString(), modifiedAt: stat.mtime.toISOString(), sourceRevision: null, exportedFile });
    } finally {
      await source.close();
    }
  }
  return { projectId, artifacts, revisionEvidence: "not_recorded_by_external_build" };
}
