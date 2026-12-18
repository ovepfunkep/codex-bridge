import { createHash } from "node:crypto";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const manifestHash = (entries: [string, string][]) => hash(JSON.stringify(entries));

export function taskCheckSourceHash(files: ReadonlyMap<string, string | Buffer>) {
  return manifestHash([...files.keys()].sort().map(path => [path, hash(files.get(path)!)]));
}

// The caller supplies policy-checked source paths and the runner's regular-file reader.
// Reject partial snapshots, even when the extra file would be ignored by the compiler.
export async function captureTaskCheck(root: string, paths: string[],
  read: (path: string) => Promise<Buffer | null>, signal: AbortSignal) {
  const expected = new Set(paths);
  if (!paths.length || paths.length > 4000 || new Set(paths.map(p => p.toLowerCase())).size !== paths.length)
    throw Error("Invalid task check manifest.");
  const directories = new Set<string>();
  for (const path of paths) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) directories.add(path.slice(0, i));
  }
  async function visit(parent: string) {
    signal.throwIfAborted();
    const directory = join(root, parent);
    if (relative(directory, await realpath(directory)) !== "") throw Error("Linked task directory.");
    for await (const entry of await opendir(directory)) {
      signal.throwIfAborted();
      const path = parent ? parent + "/" + entry.name : entry.name;
      if (entry.isFile() && expected.delete(path)) continue;
      if (!entry.isDirectory() || !directories.has(path)) throw Error("Task differs from the registered file set.");
      await visit(path);
    }
  }
  await visit("");
  if (expected.size) throw Error("Incomplete task snapshot.");
  const files = new Map<string, Buffer>();
  let size = 0;
  for (const path of [...paths].sort()) {
    signal.throwIfAborted();
    const data = await read(path);
    if (!data || (size += data.length) > 40 * 1024 * 1024) throw Error("Invalid task check input.");
    files.set(path, data);
  }
  const checksum = taskCheckSourceHash(files);
  return { files, checksum, observation: checksum, excludedWorkspaceChanges: [] as string[] };
}

export async function checkpointMatchesCheck(sourceHash: string, paths: string[],
  checkpoint: import("./task-snapshot.js").TaskSnapshot, readBaseline: (path: string) => Promise<string>) {
  if (checkpoint.omitted !== 0 || checkpoint.omissions?.length || checkpoint.resources?.length) return false;
  const changes = new Map(checkpoint.changes.map(change => [change.path, change.after]));
  if (changes.size !== checkpoint.changes.length) return false;
  const entries: [string, string][] = [];
  for (const path of [...paths].sort()) {
    const text = changes.has(path) ? changes.get(path) : await readBaseline(path);
    if (text == null) return false;
    changes.delete(path);
    entries.push([path, hash(text)]);
  }
  return changes.size === 0 && manifestHash(entries) === sourceHash;
}

export type TaskCheckReceipt = {
  status: "passed" | "failed" | "stale" | "unavailable" | "cancelled" | "timed_out" | "not_requested";
  checkId: string; checkRunId?: string; sourceHash?: string; registrationHash?: string; exitCode?: number | null; checkpointChecksum?: string;
};

// A single empty signal file selects the already bound recipe. Keep the output handle
// open from before agent startup so the agent cannot redirect a privileged path write.
export async function taskCheckMailbox(temp: string, checkId: string, parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<TaskCheckReceipt>) {
  const output = await open(join(temp, "bridge-check.result.json"), "wx", 0o600);
  const local = new AbortController();
  const signal = AbortSignal.any([local.signal, parent]);
  let receipt: TaskCheckReceipt = { checkId, status: "not_requested" };
  let polling: Promise<void> | undefined;
  let consumed = false;
  async function poll() {
    if (relative(temp, await realpath(temp)) !== "") throw Error("Linked task scratch.");
    const file = await lstat(join(temp, "bridge-check.request")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!file || signal.aborted) return;
    consumed = true;
    if (!file.isFile() || file.nlink !== 1 || file.size !== 0) throw Error("Invalid task check request.");
    receipt = await run(signal);
  }
  const timer = setInterval(() => {
    if (consumed || polling || signal.aborted) return;
    polling = poll().catch(() => {
      consumed = true;
      receipt = { checkId, status: signal.aborted ? "cancelled" : "unavailable" };
    }).then(async () => {
      if (consumed) await output.writeFile(JSON.stringify(receipt));
    }).catch(() => { receipt = { checkId, status: "unavailable" }; }).finally(() => { polling = undefined; });
  }, 200);
  timer.unref();
  return async () => {
    clearInterval(timer);
    local.abort();
    try { await polling; } finally { await output.close(); }
    return receipt;
  };
}
