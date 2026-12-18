import { createHash } from "node:crypto";
import { mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeGitText, gitCommand, gitTarget, oidPattern, readGitBlob } from "./git-workflow.js";
import { projectOperationReview } from "./engineering.js";
import { allowsFile, BridgeError, ContentPolicyError, enforceBudget, projectBudgets, projectFileLimit, readText, requireSafeText, type Project } from "./projects.js";

export type ReviewTarget = { type: "uncommitted" } | { type: "operation"; operationId: string }
  | { type: "commit"; commit: string } | { type: "range"; from: string; to: string };
type Files = Map<string, string>;
type Blobs = Map<string, { mode: string; oid: string }>;
export const gitEvidencePath = ".git/bridge-context";

function parseBlobs(output: string, index: boolean): Blobs {
  const entries: Blobs = new Map();
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, second, third] = entry.slice(0, tab).split(" ");
    const oid = index ? second : third;
    if (tab < 0 || !oidPattern.test(oid) || (index && third !== "0")) {
      throw new BridgeError("Git index has unresolved conflicts or unsupported entries.");
    }
    entries.set(entry.slice(tab + 1), { mode, oid });
  }
  return entries;
}

function changed(before: Blobs, after: Blobs) {
  return new Set([...before.keys(), ...after.keys()].filter((path) =>
    before.get(path)?.oid !== after.get(path)?.oid || before.get(path)?.mode !== after.get(path)?.mode));
}

function allowed(project: Project, path: string) {
  try { return allowsFile(project, path); } catch { return false; }
}

function assertSize(project: Project, files: Files) {
  const budget = projectBudgets(project);
  enforceBudget(files.size, budget.reviewPaths, "git_review_paths");
  enforceBudget([...files.values()].reduce((total, text) => total + Buffer.byteLength(text), 0), budget.reviewBytes, "git_review_bytes");
  if (process.platform === "win32" && new Set([...files.keys()].map((path) => path.toLowerCase())).size !== files.size) {
    throw new BridgeError("Review context contains paths that alias on Windows.");
  }
}

async function overlay(cwd: string, before: Files, after: Files, abort: AbortSignal) {
  for (const [path, text] of before) {
    abort.throwIfAborted();
    if (!after.has(path)) {
      await unlink(join(cwd, path));
      for (let folder = dirname(join(cwd, path)); folder !== cwd; folder = dirname(folder)) {
        try { await rmdir(folder); }
        catch (error) {
          if (["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) break;
          throw error;
        }
      }
    }
  }
  for (const [path, text] of after) {
    abort.throwIfAborted();
    if (before.get(path) === text) continue;
    const file = join(cwd, path);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, text, { mode: 0o600 });
  }
}

export async function repositoryContext(project: Project, cwd: string, target: ReviewTarget | undefined, abort: AbortSignal) {
  if (!project.trustedDeveloper) throw new BridgeError("Repository context requires Trusted Developer.");
  let base: Files, staged: Files, work: Files;
  const omitted = new Set<string>();
  const budget = projectBudgets(project);
  const selected = new Set<string>();
  const denied = new Set<string>();
  const diagnostics = new Map<string, ContentPolicyError["diagnostic"]>();
  let source: { head?: string; from?: string; to?: string; operationChecksum?: string };
  const history: { sha: string; files: Files }[] = [];
  const original = (args: string[]) => {
    abort.throwIfAborted();
    return gitCommand(project, args, { signal: abort, reviewRead: true });
  };
  const live = (path: string) => {
    abort.throwIfAborted();
    return readText(project.root, path, projectFileLimit(project)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") denied.add(path);
      if (error instanceof ContentPolicyError && diagnostics.size < 20) diagnostics.set(path, error.diagnostic);
      return null;
    });
  };
  const safe = (path: string, text: string | null) => {
    if (text === null) return false;
    try { requireSafeText(text, path, projectFileLimit(project), project); }
    catch (error) {
      if (!(error instanceof ContentPolicyError)) throw error;
      denied.add(path);
      if (diagnostics.size < 20) diagnostics.set(path, error.diagnostic);
      return false;
    }
    return true;
  };
  const tree = async (sha: string) => parseBlobs((await original(["ls-tree", "-r", "-z", sha])).stdout, false);
  const ref = async (sha: string) => {
    if (!oidPattern.test(sha)) throw new BridgeError("Review requires a full commit SHA.");
    return (await original(["rev-parse", "--verify", sha + "^{commit}"])).stdout.trim();
  };

  if (target?.type === "operation") {
    const data = await projectOperationReview(project.id, target.operationId);
    source = { head: data.head, operationChecksum: data.checksum };
    base = new Map();
    work = new Map();
    for (const [path, text] of data.before) {
      selected.add(path);
      if (allowed(project, path) && safe(path, text)) base.set(path, text!);
    }
    for (const [path, text] of data.after) {
      if (allowed(project, path) && safe(path, text)) work.set(path, text!);
      if (!allowed(project, path)) denied.add(path);
    }
    staged = base;
  } else {
    const current = await gitTarget(project);
    const head = await tree(current.head);
    const rawIndex = await original(["ls-files", "--stage", "-z"]);
    const index = parseBlobs(rawIndex.stdout, true);
    const rawUntracked = await original(["ls-files", "--others", "--exclude-standard", "-z"]);
    const untracked = rawUntracked.stdout.split("\0").filter(Boolean);
    const rawEol = await original(["ls-files", "--eol", "-z"]);
    const normalized = new Set(rawEol.stdout.split("\0").flatMap((entry) => {
      const tab = entry.indexOf("\t");
      return tab >= 0 && /^i\/lf\s+w\/(?:crlf|mixed)\s+attr\/.*(?:text|eol=)/.test(entry.slice(0, tab))
        ? [entry.slice(tab + 1)] : [];
    }));
    const livePaths = [...new Set([...index.keys(), ...untracked])];
    enforceBudget(livePaths.length + head.size, budget.reviewPaths * 2, "git_review_path_inventory");
    const worktree: Files = new Map();
    const cached = new Map<string, string>();
    let cachedBytes = 0;
    function cache(oid: string, text: string) {
      if (cached.has(oid)) return;
      cachedBytes += Buffer.byteLength(text);
      enforceBudget(cachedBytes, budget.reviewBytes * 2, "git_review_cached_bytes");
      cached.set(oid, text);
    }
    const liveFingerprint = createHash("sha256");
    const digest = (text: string) => createHash(current.head.length === 64 ? "sha256" : "sha1")
      .update("blob " + Buffer.byteLength(text) + "\0").update(text).digest("hex");
    const historic = target?.type === "commit" || target?.type === "range";
    if (!historic) {
      for (const path of changed(head, index)) selected.add(path);
      for (const path of untracked) selected.add(path);
    }
    for (const path of livePaths) {
      if (!allowed(project, path)) {
        if (!historic) denied.add(path);
        continue;
      }
      const text = await live(path);
      if (!historic) liveFingerprint.update(JSON.stringify([path, text]));
      if (!safe(path, text)) {
        if (!historic && index.has(path)) selected.add(path);
        continue;
      }
      const workText = normalized.has(path) ? text!.replaceAll("\r\n", "\n") : text!;
      const oid = digest(workText);
      cache(oid, workText);
      worktree.set(path, workText);
      if (!historic && oid !== index.get(path)?.oid) selected.add(path);
    }
    const fromBlobs = async (entries: Blobs): Promise<Files> => {
      const files: Files = new Map();
      const jobs = [...entries];
      for (let offset = 0; offset < jobs.length; offset += 12) {
        await Promise.all(jobs.slice(offset, offset + 12).map(async ([path, { mode, oid }]) => {
          if (!allowed(project, path)) return;
          if (mode !== "100644" && mode !== "100755") { denied.add(path); return; }
          let text = cached.get(oid);
          if (text === undefined) {
            try { text = decodeGitText(await readGitBlob(project, oid, path, budget.fileBytes, abort), path); }
            catch (error) {
              if (!(error instanceof ContentPolicyError)) throw error;
              denied.add(path);
              if (diagnostics.size < 20) diagnostics.set(path, error.diagnostic);
              return;
            }
            if (digest(text) !== oid) { denied.add(path); return; }
            cache(oid, text);
          }
          if (safe(path, text)) files.set(path, text);
        }));
      }
      return files;
    };
    if (historic) {
      const to = await ref(target.type === "commit" ? target.commit : target.to);
      const from = target.type === "range" ? await ref(target.from)
        : (await original(["rev-list", "--parents", "-n", "1", to])).stdout.trim().split(" ")[1];
      const [old, next] = await Promise.all([from ? tree(from) : new Map(), tree(to)]);
      for (const path of changed(old, next)) selected.add(path);
      [base, work] = await Promise.all([fromBlobs(old), fromBlobs(next)]);
      staged = base;
      source = { from, to };
    } else {
      source = { head: current.head };
      base = await fromBlobs(head);
      staged = await fromBlobs(index);
      work = worktree;
      if (!target) {
        const log = (await original(["rev-list", "--first-parent", "--max-count=5", current.head])).stdout.trim().split(/\s+/);
        for (const sha of log.slice(1).reverse()) history.push({ sha, files: await fromBlobs(await tree(sha)) });
      }
      const verified = createHash("sha256");
      for (const path of livePaths) {
        if (allowed(project, path)) verified.update(JSON.stringify([path, await live(path)]));
      }
      if (verified.digest("hex") !== liveFingerprint.digest("hex") ||
        (await gitTarget(project)).head !== current.head ||
        (await original(["ls-files", "--stage", "-z"])).stdout !== rawIndex.stdout ||
        (await original(["ls-files", "--others", "--exclude-standard", "-z"])).stdout !== rawUntracked.stdout) {
        throw new BridgeError("Repository changed while preparing the review snapshot. Retry the task.");
      }
    }
  }

  for (const path of selected) if (!allowed(project, path) || denied.has(path)) omitted.add(path);
  for (const path of denied) for (const version of [base, staged, work, ...history.map(({ files }) => files)]) version.delete(path);
  for (const version of [base, staged, work, ...history.map(({ files }) => files)]) assertSize(project, version);
  const snapshot = { ...project, root: cwd };
  const git = (args: string[]) => {
    abort.throwIfAborted();
    return gitCommand(snapshot, args, { signal: abort, snapshot: true });
  };
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  await git(["init", "--quiet", "--template="]);
  await mkdir(join(cwd, ".git", "info"), { recursive: true });
  await writeFile(join(cwd, ".git", "info", "attributes"), "* -text -filter -ident -working-tree-encoding\n");
  const add = async (files: Files) => {
    await git(["add", "--all", "--force", "--", "."]);
    const indexed = new Set((await git(["ls-files", "--cached", "-z"])).stdout.split("\0").filter(Boolean));
    if (indexed.size !== files.size || [...files.keys()].some(path => !indexed.has(path))) {
      throw new BridgeError("Git add did not index every file expected in the isolated review snapshot.");
    }
  };
  const commit = async (message: string, files: Files) => {
    await add(files);
    await git(["-c", "user.name=Codex Bridge", "-c", "user.email=bridge@example.invalid",
      "-c", "commit.gpgSign=false", "commit", "--quiet", "--allow-empty", "-m", message]);
  };
  let previous: Files = new Map();
  for (const entry of [...history, { sha: source.head ?? source.from, files: base }]) {
    await overlay(cwd, previous, entry.files, abort);
    await commit(entry.sha ? "Source revision " + entry.sha : "Review baseline", entry.files);
    previous = entry.files;
  }
  await overlay(cwd, base, staged, abort);
  await add(staged);
  await overlay(cwd, staged, work, abort);
  const evidence = join(cwd, gitEvidencePath);
  await mkdir(evidence, { mode: 0o700 });
  const gitStatus = await git(["status", "--porcelain=v1", "--untracked-files=all", "--no-renames"]);
  await writeFile(join(evidence, "status.txt"), gitStatus.stdout, { mode: 0o600 });
  let gitEvidenceIncomplete = false;
  for (const [file, flags] of [["staged.patch", ["--cached"]], ["unstaged.patch", []]] as const) {
    try {
      const { stdout } = await git(["diff", "--no-ext-diff", "--no-textconv", ...flags, "--"]);
      await writeFile(join(evidence, file), stdout, { mode: 0o600 });
    } catch (error) {
      abort.throwIfAborted();
      if (!(error instanceof BridgeError)) throw error;
      gitEvidenceIncomplete = true;
      await writeFile(join(evidence, file), "Git diff exceeded the captured output limit or could not be collected. Read the affected files and Git objects directly.\n",
        { mode: 0o600 });
    }
  }
  const same = (left: Files, right: Files, path: string) => left.get(path) === right.get(path);
  const covered = [...new Set([...base.keys(), ...staged.keys(), ...work.keys()])].filter((path) =>
    !same(base, staged, path) || !same(staged, work, path));
  const represented = new Set(covered);
  for (const path of selected) if (!represented.has(path)) omitted.add(path);
  const fingerprint = createHash("sha256");
  for (const version of [base, staged, work]) {
    fingerprint.update("\0");
    for (const path of [...version.keys()].sort()) fingerprint.update(JSON.stringify([path, version.get(path)]) + "\n");
  }
  return { ...source, availableFiles: new Set([...base.keys(), ...staged.keys(), ...work.keys()]).size,
    changedFiles: covered.length, excludedChangedFiles: omitted.size,
    excludedPaths: new Set([...omitted, ...denied]).size,
    snapshotHash: fingerprint.digest("hex"), gitEvidenceIncomplete,
    ...(diagnostics.size ? { diagnostics: [...diagnostics.values()] } : {}),
    coverage: omitted.size || denied.size ? "partial" : "complete_for_snapshot",
    historyCommits: target ? 0 : history.length + 1 };
}
