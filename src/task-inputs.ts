import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { BridgeError, checkedRoot, pickProject, projectId, requireSafeText, safePath, stateRoot, taskId } from "./projects.js";
import { readExactFile, sha } from "./structural-files.js";
import { privateReplayByteLimits, privateReplayRoles, type PrivateReplayRole } from "./jvm-replay.js";
import { z } from "zod";

export const inputIds = z.array(taskId).max(8);
export const preflightRequirements = z.strictObject({
  registeredCheck: projectId.optional(),
  files: z.array(z.strictObject({path:z.string().min(1).max(240), required:z.boolean().default(true)})).max(32).default([]),
  tools: z.array(z.strictObject({name:z.enum(["node","python","java","javac","gradle","android-sdk","playwright"]), required:z.boolean().default(true)})).max(8).default([]),
});
export const inputDirectory = ".bridge-inputs";
const limit = 32 * 1024 * 1024;
const retention = 7 * 86400_000;
const archive = join(stateRoot, "task-inputs");
const receipt = z.strictObject({ projectId: z.string(), name: z.string(), bytes: z.number().int().min(0).max(limit),
  sha256: z.string().regex(/^[a-f0-9]{64}$/), expires: z.number() });
export const privateReplayRole = z.enum(privateReplayRoles);
const storedReceipt = z.union([receipt, receipt.omit({ name: true }).extend({ privateReplayRole })]);

export async function approveTaskInput(projectId: string, file: string, role?: PrivateReplayRole) {
  const project = await pickProject(projectId, []);
  if (!project.trustedDeveloper || !isAbsolute(file)) throw new BridgeError("Use an absolute input path for a Trusted Developer project.");
  if (role && !project.allowTasks) throw new BridgeError("Private replay approvals require an authorized task project.");
  const downloads = await checkedRoot(join(homedir(), "Downloads"));
  const path = relative(downloads, resolve(file)).split(sep).join("/");
  safePath(path);
  const name = basename(path);
  if (/(?:auth|credential|secret|password|signing|token|keychain|cookie)/i.test(name))
    throw new BridgeError("Protected credentials cannot be approved as task inputs.");
  const maxBytes = role ? privateReplayByteLimits[role] : limit;
  const bytes = await readExactFile(downloads, path, maxBytes);
  if (role === "jpeg" && (!/\.jpe?g$/i.test(name) || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) ||
      role === "expectations" && (!/\.json$/i.test(name) || !bytes.length)) {
    throw new BridgeError("Private input does not match the selected role.");
  }
  try {
    const text = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(bytes);
    if (!text.includes("\0") || /\.(?:json|jsonl|csv|tsv|txt|log|ya?ml|toml|xml)$/i.test(name))
      requireSafeText(text, name, limit);
    if (role === "expectations") JSON.parse(text);
  } catch (error) {
    if (!(error instanceof TypeError) || /\.(?:json|jsonl|csv|tsv|txt|log|ya?ml|toml|xml)$/i.test(name)) throw error;
  }
  const id = randomUUID();
  const info = { projectId, ...(role ? {privateReplayRole:role} : {name}),
    bytes: bytes.length, sha256: sha(bytes), expires: Date.now() + retention };
  await mkdir(archive, {recursive:true, mode:0o700});
  const root = await checkedRoot(archive);
  for (const entry of await readdir(root,{withFileTypes:true})) {
    if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
    const stored = await readExactFile(root,entry.name,4096).then(bytes => storedReceipt.safeParse(JSON.parse(bytes.toString("utf8")))).catch(() => null);
    if (stored?.success && stored.data.expires <= Date.now()) await removeTaskInput(entry.name.slice(0,-5));
  }
  await writeFile(join(root, id + ".data"), bytes, {flag:"wx",mode:0o600,flush:true});
  try { await writeFile(join(root,id + ".json"), JSON.stringify(info), {flag:"wx",mode:0o600,flush:true}); }
  catch (error) { await unlink(join(root,id + ".data")); throw error; }
  return {inputId:id, ...info};
}

export async function removeTaskInput(id: string) {
  taskId.parse(id);
  const root = await checkedRoot(archive);
  for (const suffix of [".json", ".data"]) {
    await unlink(join(root,id + suffix)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function inputApproval(projectId: string, id: string) {
  taskId.parse(id);
  const root = await checkedRoot(archive);
  const info = storedReceipt.parse(JSON.parse((await readExactFile(root,id + ".json",4096)).toString("utf8")));
  if (info.projectId !== projectId || info.expires <= Date.now()) throw new BridgeError("The input approval expired or belongs to another project.");
  return { root, info };
}

export async function privateTaskInputApproval(projectId: string, id: string) {
  const { info } = await inputApproval(projectId, id);
  if (!("privateReplayRole" in info)) throw new BridgeError("A private replay approval is required.");
  return { inputId:id, ...info };
}

export async function taskInput(projectId: string, id: string) {
  const { root, info } = await inputApproval(projectId, id);
  if ("privateReplayRole" in info) throw new BridgeError("Private replay inputs are unavailable to ordinary tasks.");
  if (safePath(info.name) !== basename(info.name)) throw new BridgeError("Invalid input name.");
  const bytes = await readExactFile(root,id + ".data",info.bytes);
  if (bytes.length !== info.bytes || sha(bytes) !== info.sha256) throw new BridgeError("Approved input failed its integrity check.");
  return {inputId:id, info, bytes};
}

export async function stageTaskInputs(root: string, projectId: string, ids: string[]) {
  if (!ids.length) return [];
  const directory = join(await checkedRoot(root), inputDirectory);
  await mkdir(directory,{mode:0o700});
  const staged: string[] = [];
  try {
    for (const id of ids) {
      const {info,bytes} = await taskInput(projectId,id);
      const name = id + "-" + info.name;
      const path = join(directory,name);
      await writeFile(path,bytes,{flag:"wx",mode:0o400,flush:true});
      staged.push(path);
      if (sha(await readExactFile(await checkedRoot(directory),name,info.bytes)) !== info.sha256) throw new BridgeError("Staged input failed its integrity check.");
    }
    return staged;
  } catch (error) {
    await clearTaskInputs(staged,directory);
    throw error;
  }
}

export async function clearTaskInputs(files: string[], directory: string) {
  await checkedRoot(directory);
  for (const file of files) {
    // Windows must clear the read-only attribute before unlinking the staged file.
    const name = basename(file);
    await readExactFile(directory,name,limit);
    await chmod(file,0o600);
    await unlink(file);
  }
  await rmdir(directory);
}
