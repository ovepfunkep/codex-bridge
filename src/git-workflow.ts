import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { allowsFile, BridgeError, checkedRoot, enforceBudget, gitExecutable, projectBudgets, ContentPolicyError, redact, samePath, type Project } from "./projects.js";

export const oidPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export type GitTarget = { branch: string | null; head: string; matchesPolicy: boolean };

export async function gitCommand(project: Project, args: string[], options: {
  input?: string | Buffer; index?: string; tolerate?: number[]; network?: boolean; signal?: AbortSignal; snapshot?: boolean; reviewRead?: boolean; blobBytes?: number;
} = {}) {
  const git = await gitExecutable();
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|home|userprofile|localappdata|appdata|programfiles)$/i.test(key)));
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = nullDevice;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_ALLOW_PROTOCOL = options.network ? "https" : "";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  if (!options.network) env.GIT_NO_LAZY_FETCH = "1";
  if (options.index) env.GIT_INDEX_FILE = options.index;
  const config = [
    "core.fsmonitor=false", "core.untrackedCache=false", "core.hooksPath=" + nullDevice,
    "core.attributesFile=" + nullDevice, "core.quotePath=false", "submodule.recurse=false",
  ];
  if (options.snapshot && process.platform === "win32") config.push("core.longpaths=true");
  if (!options.index && !["apply", "update-ref", "push"].includes(args[0])) env.GIT_OPTIONAL_LOCKS = "0";
  if (options.network) config.push("credential.helper=", "credential.helper=manager", "credential.interactive=never",
    "http.followRedirects=false", "http.sslVerify=true", "http.extraHeader=");
  return new Promise<{ stdout: string; stdoutBytes: Buffer; code: number }>((resolve, reject) => {
    const child = execFile(git, ["--no-pager", "--literal-pathspecs", ...config.flatMap((value) => ["-c", value]), ...args],
      { cwd: project.root, env, windowsHide: true, encoding: "buffer", maxBuffer: options.blobBytes ?? projectBudgets(project).gitMetadataBytes, timeout: options.network || options.snapshot || options.reviewRead ? 45_000 : 10_000,
        signal: options.signal },
      (error, output, errors) => {
        const stderr = errors.toString("utf8");
        const code = error?.code;
        if (!error || (typeof code === "number" && options.tolerate?.includes(code))) {
          resolve({ stdout: options.blobBytes === undefined ? output.toString("utf8") : "", stdoutBytes: output, code: typeof code === "number" ? code : 0 });
        } else {
          if (args[0] === "apply") reject(new BridgeError("Git rejected the patch: " + redact(stderr.trim()).slice(0, 750)));
          else {
            const reason = code === "ENOENT" ? "registered Git executable or working directory is missing"
              : code === "EACCES" || code === "EPERM" ? "access denied at process startup"
              : error.name === "AbortError" ? "operation cancelled"
              : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output exceeded the capture limit"
              : error.killed ? "command timed out"
              : /index\.lock|another git process/i.test(stderr) ? "Git index lock"
              : /filename too long|file name too long/i.test(stderr) ? "Windows path length"
              : /permission denied|access is denied/i.test(stderr) ? "filesystem permission denied"
              : /not a git repository/i.test(stderr) ? "working directory is not a Git repository"
              : /dubious ownership/i.test(stderr) ? "Git rejected repository ownership"
              : typeof code === "number" ? "exit code " + code : "process failed";
            const detail = options.snapshot && stderr.trim()
              ? " " + redact(stderr.trim().replaceAll(project.root, "<snapshot>").replaceAll(project.root.replaceAll("\\", "/"), "<snapshot>")).slice(0, 500)
              : "";
            const phase = args[0] === "ls-files" && ["--stage", "--others", "--eol"].includes(args[1]) ? " " + args[1] : "";
            reject(new BridgeError("Git " + args[0] + phase + ": " + reason + "." + detail));
          }
        }
      });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export async function readGitBlob(project: Project, oid: string, path: string, limit: number, signal?: AbortSignal) {
  if (!oidPattern.test(oid)) throw new BridgeError("Unexpected Git object.");
  const size = Number((await gitCommand(project, ["cat-file", "-s", oid], {signal, reviewRead: true})).stdout.trim());
  if (!Number.isSafeInteger(size) || size < 0) throw new BridgeError("Invalid Git object size.");
  enforceBudget(size, limit, "git_blob_bytes", path);
  const {stdoutBytes} = await gitCommand(project, ["cat-file", "blob", oid], {signal, reviewRead: true, blobBytes: Math.max(size, 4096)});
  if (stdoutBytes.length !== size) throw new BridgeError("Git object size differs from its header.");
  return stdoutBytes;
}

export function decodeGitText(bytes: Buffer, path: string) {
  try { return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes); }
  catch { throw new ContentPolicyError({code: "invalid_utf8", rule: "git_blob_decode", path}); }
}

async function gitRoot(project: Project) {
  const { stdout } = await gitCommand(project, ["rev-parse", "--show-toplevel"]);
  if (!samePath(stdout.trim(), project.root)) throw new BridgeError("Expected an exact Git checkout root.");
}

export async function gitTarget(project: Project): Promise<GitTarget> {
  await gitRoot(project);
  const head = (await gitCommand(project, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
  const ref = (await gitCommand(project, ["symbolic-ref", "--quiet", "HEAD"], { tolerate: [1] })).stdout.trim();
  if (!oidPattern.test(head)) throw new BridgeError("Git HEAD is unavailable.");
  const branch = ref.startsWith("refs/heads/") ? ref.slice(11) : null;
  return { branch, head, matchesPolicy: !!branch && branch === project.workflow?.branch };
}

export async function requireGitWrite(project: Project, expectedHead?: string) {
  const target = await gitTarget(project);
  if (!target.matchesPolicy) throw new BridgeError("Actual branch does not match the branch authorized by local workflow policy.");
  const metadata = join(project.root, ".git");
  const gitDir = (await gitCommand(project, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  if (!samePath(gitDir, metadata) || !samePath(await checkedRoot(metadata), await realpath(metadata))) {
    throw new BridgeError("Workflow writes require a regular standalone Git checkout.");
  }
  const filters = await gitCommand(project, ["config", "--name-only", "--get-regexp", "^filter\\."], { tolerate: [1] });
  if (filters.stdout) throw new BridgeError("External Git filters are outside the workflow policy.");
  if (expectedHead && target.head !== expectedHead) throw new BridgeError("Git HEAD changed. Refresh the operation.");
  return { ...target, metadata };
}

function entries(text: string) {
  const fields = text.split("\0");
  const commits = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [oid, parents, date, subject] = fields.slice(i, i + 4);
    if (!oidPattern.test(oid)) throw new BridgeError("Git returned unexpected commit metadata.");
    commits.push({ oid, parents: parents.split(" ").filter((id) => oidPattern.test(id)), date, subject: redact(subject).slice(0, 300) });
  }
  return commits;
}

export async function gitLog(project: Project, limit: number) {
  await gitRoot(project);
  const { stdout } = await gitCommand(project, ["log", "-z", "--format=%H%x00%P%x00%aI%x00%s", "-n", String(limit), "HEAD", "--"]);
  return entries(stdout);
}

export async function commitDetails(project: Project, oid: string) {
  if (!oidPattern.test(oid)) throw new BridgeError("Use a full Git commit ID.");
  await gitRoot(project);
  const { code } = await gitCommand(project, ["merge-base", "--is-ancestor", oid, "HEAD"], { tolerate: [1, 128] });
  if (code) throw new BridgeError("Commit is not reachable from the current project branch.");
  const { stdout } = await gitCommand(project, ["log", "-z", "--format=%H%x00%P%x00%aI%x00%s", "-1", oid, "--"]);
  const commit = entries(stdout)[0];
  const paths = (await gitCommand(project, ["diff-tree", "--root", "--no-commit-id", "--no-renames", "--name-only", "-r", "-z", oid, "--"])).stdout.split("\0");
  const files = paths.filter((path) => {
    if (!path) return false;
    try { return allowsFile(project, path); } catch { return false; }
  });
  return { ...commit, files: files.slice(0, 80), truncated: files.length > 80 };
}

export async function projectSyncStatus(project: Project, live: boolean) {
  const target = await gitTarget(project);
  const remote = project.workflow?.pushRemote;
  const branch = project.workflow?.branch;
  if (!remote || !branch) return { ...target, trackingHead: null, remoteHead: null, remoteStatus: "not_configured" };
  const tracking = "refs/remotes/" + remote.name + "/" + branch;
  const ref = "refs/heads/" + branch;
  const trackingHead = (await gitCommand(project, ["rev-parse", "--verify", tracking], { tolerate: [128] })).stdout.trim() || null;
  let remoteHead: string | null = null;
  if (live) {
    await checkedRemote(project);
    const response = (await gitCommand(project, ["ls-remote", "--refs", remote.httpsUrl, ref], { network: true })).stdout.trim().split("\t");
    if (oidPattern.test(response[0]) && response[1] === ref) remoteHead = response[0];
  }
  const range = trackingHead && (await gitCommand(project, ["rev-list", "--left-right", "--count", target.head + "..." + trackingHead])).stdout.trim().split(/\s+/);
  return { ...target, remote: remote.name, remoteBranch: branch, trackingHead, remoteHead,
    remoteStatus: live ? remoteHead ? "observed" : "branch_missing" : "not_requested",
    trackingAhead: range ? Number(range[0]) : null, trackingBehind: range ? Number(range[1]) : null };
}

export async function checkedRemote(project: Project) {
  const remote = project.workflow?.pushRemote;
  if (!remote) throw new BridgeError("No pinned HTTPS remote is configured.");
  const rewrites = await gitCommand(project, ["config", "--name-only", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"], { tolerate: [1] });
  if (rewrites.stdout) throw new BridgeError("Git URL rewrites are outside the pinned remote policy.");
  const url = (await gitCommand(project, ["remote", "get-url", "--all", remote.name])).stdout.trim();
  if (url !== remote.httpsUrl) throw new BridgeError("The fetch URL differs from the pinned HTTPS remote.");
  return remote;
}

export async function fetchProjectRemote(project: Project, expectedHead: string) {
  const git = await requireGitWrite(project, expectedHead);
  const remote = await checkedRemote(project);
  const tracking = "refs/remotes/" + remote.name + "/" + git.branch;
  await gitCommand(project, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "--no-recurse-submodules",
    "--refmap=", remote.httpsUrl, "refs/heads/" + git.branch + ":" + tracking], { network: true });
  return projectSyncStatus(project, false);
}
