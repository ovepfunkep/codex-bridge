import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { binaryAllowed, structuralTextAllowed } from "./structural-files.js";
import { structuralCommitReceipts } from "./structural-operations.js";
import { gitCommand } from "./git-workflow.js";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { allowsFile, BridgeError, checkedDirectory, gitExecutable, pickProject, projectFileLimit, readText, redact, safePath,
  samePath, withinReadableScope, type Project } from "./projects.js";

function classify(path: string) {
  if (/\.(?:md|txt)$/i.test(path)) return "documentation";
  if (/(?:^|\/)(?:test[s]?|e2e|__tests__)(?:\/|$)|\.(?:test|spec)\./i.test(path)) return "test";
  return "implementation";
}

export async function inventory(project: Project, under: string | undefined, limit: number, documentationOnly = false) {
  if (under) safePath(under);
  const files: { path: string; kind: ReturnType<typeof classify>; bytes: number }[] = [];
  const listed = new Set<string>();
  let visited = 0;
  let truncated = false;
  const matches = (path: string) => !under || path.startsWith(under + "/") || path === under;

  async function add(path: string) {
    if (listed.has(path) || !matches(path) || !allowsFile(project, path)) return;
    const kind = classify(path);
    if (documentationOnly && kind !== "documentation") return;
    try {
      const parent = path.split("/").slice(0, -1).join("/");
      if (parent) await checkedDirectory(project.root, parent);
      const stat = await lstat(join(project.root, path));
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > projectFileLimit(project)) return;
      listed.add(path);
      if (files.length < limit) files.push({ path, kind, bytes: stat.size });
      else truncated = true;
    } catch (error) {
      if (!(error instanceof BridgeError) && !["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code || "")) {
        throw error;
      }
    }
  }

  async function visit(relative: string, depth: number) {
    if (truncated || !withinReadableScope(project, relative)) return;
    if (depth > 10) { truncated = true; return; }
    let directory;
    try {
      directory = await opendir(await checkedDirectory(project.root, relative));
    } catch (error) {
      if (error instanceof BridgeError || ["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code || "")) return;
      throw error;
    }
    for await (const entry of directory) {
      if (++visited > 3000) { truncated = true; return; }
      const path = relative + "/" + entry.name;
      try { safePath(path); } catch { continue; }
      if (entry.isDirectory()) await visit(path, depth + 1);
      else if (entry.isFile()) await add(path);
      if (truncated) return;
    }
  }

  for (const path of [...project.files, ...project.readOnlyFiles]) await add(path);
  for (const root of project.readRoots) {
    if (!under || root === under || root.startsWith(under + "/")) await visit(root, 0);
    else if (under.startsWith(root + "/")) {
      await add(under);
      await visit(under, 0);
    }
  }
  if ((project.trustedDeveloper || project.freedomMode) && !truncated) {
    const paths = (await gitCommand(project, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).stdout.split("\0");
    for (const path of paths) {
      if (!path) continue;
      try { safePath(path); } catch { continue; }
      await add(path);
      if (truncated) break;
    }
  }
  const directories = new Set<string>();
  for (const { path } of files) {
    const parts = path.split("/");
    parts.pop();
    while (parts.length) {
      const parent = parts.join("/");
      if (matches(parent)) directories.add(parent);
      parts.pop();
    }
  }
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), directories: [...directories].sort(), truncated };
}

export async function projectTree(id: string, under?: string, limit = 100) {
  const project = await pickProject(id, []);
  return { projectId: id, under: under ?? null, ...await inventory(project, under, limit) };
}

export async function searchDocuments(id: string, query: string, limit = 10) {
  const project = await pickProject(id, []);
  const { files, truncated } = await inventory(project, undefined, 200, true);
  const terms = [...new Set(query.toLowerCase().split(/\s+/))].filter(Boolean).slice(0, 8);
  const hits: { path: string; line: number | null; snippet: string | null; score: number }[] = [];
  let bytes = 0;
  let budgetExhausted = false;
  for (const file of files) {
    if (bytes + file.bytes > 1024 * 1024) { budgetExhausted = true; continue; }
    bytes += file.bytes;
    let content;
    try { content = redact(await readText(project.root, file.path, projectFileLimit(project)), file.path, project.reviewedContent[file.path]); } catch { continue; }
    const pathScore = terms.filter((term) => file.path.toLowerCase().includes(term)).length * 3;
    let match = { line: null as number | null, snippet: null as string | null, score: 0 };
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      const lower = line.toLowerCase();
      const score = terms.filter((term) => lower.includes(term)).length;
      if (score > match.score) {
        const position = Math.max(0, lower.indexOf(terms.find((term) => lower.includes(term))!) - 30);
        match = { line: index + 1, snippet: line.slice(position, position + 220), score };
      }
    }
    if (pathScore || match.score) hits.push({ path: file.path, ...match, score: pathScore + match.score });
  }
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return { projectId: id, hits: hits.slice(0, limit), truncated: truncated || budgetExhausted || hits.length > limit };
}

export async function gitRead(root: string, args: string[], allowedFailure?: number) {
  const git = await gitExecutable();
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|windir|temp|tmp|home|userprofile|localappdata)$/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  return new Promise<string | null>((resolve, reject) => {
    execFile(git, ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "submodule.recurse=false", "-c", "core.quotePath=false", ...args],
    { cwd: root, env, timeout: 5000, maxBuffer: args[0] === "status" ? 16 * 1024 * 1024 : 750 * 1024, windowsHide: true },
    (error, stdout) => {
      if (!error) resolve(stdout);
      else if (allowedFailure !== undefined && error.code === allowedFailure) resolve(null);
      else reject(new BridgeError("Git data is unavailable for this project."));
    });
  });
}

async function requireReadOnlyGit(root: string) {
  const top = (await gitRead(root, ["rev-parse", "--show-toplevel"], 128))?.trim();
  if (!top || !samePath(root, top)) throw new BridgeError("The project root is not the root of a readable Git checkout.");
  const filters = await gitRead(root, ["config", "--name-only", "--get-regexp", "^filter\\."], 1);
  if (filters?.trim()) throw new BridgeError("Git status and diff are disabled for repositories with external content filters.");
}

export async function projectGit(id: string, limit = 150, cursor?: string) {
  const project = await pickProject(id, []);
  await requireReadOnlyGit(project.root);
  const scopes = [...new Set([...project.files, ...project.readOnlyFiles, ...project.readRoots])];
  const [branch, head, status] = await Promise.all([
    gitRead(project.root, ["symbolic-ref", "--quiet", "--short", "HEAD"], 1),
    gitRead(project.root, ["rev-parse", "--verify", "HEAD"], 128),
    (project.trustedDeveloper || scopes.length) ? gitRead(project.root, ["status", "--porcelain=v1", "-z", "--no-renames",
      "--untracked-files=all", "--ignore-submodules=all", "--", ...(project.trustedDeveloper ? [] : scopes)]) : null,
  ]);
  const structural = project.trustedDeveloper && head ? structuralCommitReceipts(project, head.trim()) : new Map();
  const changes = (status ?? "").split("\0").flatMap((line) => {
    if (!line) return [];
    const path = line.slice(3);
    try {
      safePath(path);
      const permitted = allowsFile(project, path) || (project.trustedDeveloper &&
        (binaryAllowed(project, path) || structuralTextAllowed(project, path) || project.workflowWriteFiles.includes(path) || structural.has(path)));
      return permitted ? [{ status: line.slice(0, 2), path }] : [];
    } catch { return []; }
  });
  changes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const fingerprint = createHash("sha256").update(JSON.stringify([head, branch, changes])).digest("hex");
  const [offsetText, previous] = cursor?.split(":") ?? ["0"];
  const offset = Number(offsetText);
  if (cursor && (previous !== fingerprint || !Number.isSafeInteger(offset) || offset >= changes.length)) {
    throw new BridgeError("Git status changed or the page cursor is invalid. Start again from the first page.");
  }
  const policy = project.workflow;
  const remote = policy?.pushRemote ? {
    name: policy.pushRemote.name, branch: policy.branch, source: "local_tracking_ref",
    head: (await gitRead(project.root, ["rev-parse", "--verify", `refs/remotes/${policy.pushRemote.name}/${policy.branch}`], 128))?.trim() ?? null,
  } : null;
  return { projectId: id, branch: branch ? redact(branch.trim()).slice(0, 180) : null, head: head?.trim() ?? null, remote,
    changes: changes.slice(offset, offset + limit), totalChanges: changes.length,
    nextCursor: offset + limit < changes.length ? (offset + limit) + ":" + fingerprint : null,
    truncated: offset + limit < changes.length, scope: "approved_paths" };
}

export async function projectGitDiff(id: string, files: string[], staged: boolean) {
  const project = await pickProject(id, files);
  await requireReadOnlyGit(project.root);
  for (const file of files) {
    const path = join(project.root, file);
    try {
      await readText(project.root, file, projectFileLimit(project));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = file.split("/").slice(0, -1).join("/");
      if (parent) {
        try { await checkedDirectory(project.root, parent); } catch (parentError) {
          if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
        }
      }
      const stat = await lstat(path).catch(() => undefined);
      if (stat) throw new BridgeError("Only approved regular files are accepted for a diff.");
    }
  }
  const modes = await Promise.all([
    gitRead(project.root, ["ls-files", "--stage", "-z", "--", ...files]),
    gitRead(project.root, ["ls-tree", "-r", "-z", "HEAD", "--", ...files], 128),
  ]);
  if (modes.some((output) => /(?:^|\0)(?:120000|160000) /.test(output ?? ""))) {
    throw new BridgeError("Git links and submodule objects are unavailable.");
  }
  const raw = await gitRead(project.root, ["diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv",
    "--no-color", "--no-renames", "--ignore-submodules=all", "--", ...files]) ?? "";
  const safe = redact(raw);
  return { projectId: id, files, staged, patch: safe.slice(0, 60 * 1024), redacted: safe !== raw,
    truncated: safe.length > 60 * 1024 };
}
