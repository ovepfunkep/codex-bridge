import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { delimiter, join, normalize, relative, isAbsolute, parse } from "node:path";
import { BridgeError, BridgeDiagnosticError, allowsFile, allowsTaskDirectory, checkedRoot, configuration, projectFileLimit,
  readText, redact, requireSafeText, safePath, samePath, stateRoot, ContentPolicyError, isArchivedPath, isProjectReadOnlyRoot, type Project } from "./projects.js";
import { binaryAllowed, readExactFile, readPhysicalFile, sha, validateFreedomMedia } from "./structural-files.js";
import { windows, type Outcome } from "./codex.js";
import { gitCommand, requireGitWrite } from "./git-workflow.js";
import { canReserve, database, transaction, writeProjectFiles } from "./engineering.js";
import { checksum, snapshotFiles, type TaskSnapshot } from "./task-snapshot.js";

type FileState = Map<string, string>;
type Identity = { head: string; branch: string | null; index: string; status: string };
export type Grants = { read: string[]; write: string[]; deny: string[]; path?: string };
type Journal = { identity: Identity; files: [string, string][]; media: [string,string][]; policyHash: string; omissions?: NonNullable<TaskSnapshot["omissions"]> };
type Receipt = { identity: Identity; checkpointChecksum: string; recoveryAllowed: boolean };
const hasWindowsPattern = (path: string) => /[[\]{}*?]/.test(path);
const within = (path: string, root: string) => path.toLowerCase().startsWith(root.toLowerCase() + "/");
const inPath = (path: string, root: string) => path.toLowerCase() === root.toLowerCase() || within(path, root);
const excluded = (project: Project, path: string) => project.directDevelopment!.excludedPaths.some(root => inPath(path, root));
const protectedName = /(?:^|\/)(?:\.git|\.github|\.ssh|\.aws|\.codex|\.azure|\.gnupg|\.docker|\.kube|\.npmrc|\.netrc|\.pypirc|\.env(?:\.[^/]*)?|(?:auth|credentials?|secrets?)(?:\.[^/]*)?|local\.properties|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx|jks|keystore|p8|ppk|pkcs12|kdbx|der|sig))(?:\/|$)/i;
const privateScope = /(?:^|\/)(?:private|personal(?:-data)?|diary|keystores?|signing|training-data|(?:signing|keystore|release)(?:[-.][^/]*)?\.properties)(?:\/|$)/i;
const unsafeLiveName = /(?:^|\/)(?:\.{1,2}|[.]?| +[^/]*|[^/]*[. ]|(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.[^/]*)?)(?:\/|$)|[\\:<>"|?*~\x00-\x1f\x7f]/i;
const readOnlyLive = (project: Project, path: string) =>
  isProjectReadOnlyRoot(project,path) ||
  [...project.readOnlyFiles,...project.directDevelopment!.readOnlyPaths].some(root => inPath(path,root));

function liveName(project: Project, path: string) {
  return path.length <= 240 && path === path.normalize("NFC") && !unsafeLiveName.test(path) && !hasWindowsPattern(path) &&
    !protectedName.test(path) && !privateScope.test(path) && !isArchivedPath(project,path) && (!project.directDevelopment || !excluded(project,path));
}
const isCredentialFinding = (error: unknown) => error instanceof ContentPolicyError &&
  ["secret_detected","secret_review_required"].includes(error.diagnostic.code);

async function openLiveFile(target: string, before: Awaited<ReturnType<typeof lstat>>) {
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev ||
        stat.size !== before.size || !samePath(await realpath(target),target)) throw new BridgeError("Live file changed during access.");
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function denyPaths(project: Project) {
  const policy = project.directDevelopment!;
  const keys = new Set<string>();
  return policy.excludedPaths.map(path => {
    // Hidden local directories can be denied, even though they cannot be granted.
    safePath(path.split("/").map(part => part.startsWith(".") ? "hidden" + part : part).join("/"));
    if (path.split("/").some(part => part === "." || part === "..") || hasWindowsPattern(path) ||
        ![...policy.readRoots,...policy.writeRoots].some(root => within(path, root)) || keys.has(path.toLowerCase()))
      throw new BridgeError("Invalid Direct Mode exclusion.");
    keys.add(path.toLowerCase());
    return join(project.root,path);
  });
}
const policyHash = (project: Project) => {
  const {excludedPaths, readOnlyPaths, ...policy} = project.directDevelopment!;
  return checksum(JSON.stringify([normalize(project.root).toLowerCase(), {...policy,
    ...(excludedPaths.length ? {excludedPaths} : {}), ...(readOnlyPaths.length ? {readOnlyPaths} : {})},
    project.directEngineering?.allowCreate, project.directEngineering?.allowDelete, project.workflow?.branch,
    ...(project.readOnlyRoots.length ? [project.readOnlyRoots] : [])]));
};

export function directPermissionRequired(project: Project, kind: "ask" | "edit" | "review") {
  if (!windows || !project.directDevelopment?.readOnly) throw new BridgeError("Direct Mode is disabled for this project or platform.");
  if (kind === "review") throw new BridgeError("Native Review uses an isolated Git snapshot.");
  if (kind === "edit" && (!project.trustedDeveloper || !project.directEngineering?.allowCreate || !project.directEngineering.allowDelete || !project.workflow || !project.directDevelopment.writeRoots.length))
    throw new BridgeError("Direct editing requires an owner-approved Git branch and live write roots.");
}

async function verifiedPath(project: Project, path: string, write = false) {
  const relative = safePath(path);
  if (hasWindowsPattern(relative)) throw new BridgeError("Live paths cannot contain sandbox pattern characters.");
  const target = join(project.root, relative);
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(target), target)) throw new BridgeError("Live file is linked or not a regular file: " + relative);
  if (binaryAllowed(project, relative)) {
    const bytes=await readExactFile(project.root,relative,projectFileLimit(project));
    validateFreedomMedia(project,relative,bytes);
    return { target, text: null, mediaHash: sha(bytes) };
  }
  if (!allowsFile(project, relative, write)) throw new BridgeError("Live file is outside the project file policy: " + relative);
  const content = await readText(project.root, relative, projectFileLimit(project));
  requireSafeText(content, relative, projectFileLimit(project), project);
  return { target, text: content };
}

async function collect(project: Project, roots: string[], omissions: NonNullable<TaskSnapshot["omissions"]>) {
  const files: { path: string; target: string; text: string | null; mediaHash?: string }[] = [];
  const textLimit = project.freedomMode?.snapshotBytes ?? 40 * 1024 * 1024;
  let bytes = 0, hashBytes = 0, entries = 0;
  const omit = (path: string, reason: string) => omissions.push({path:redact(path),reason,
    recovery:"Inspect the live file locally. The incomplete Direct Mode checkpoint cannot be restored automatically."});
  async function visit(root: string) {
    const directory = join(project.root,root);
    if (!samePath(await realpath(directory),directory)) { omit(root,"linked_directory"); return; }
    for await (const entry of await opendir(directory)) {
      if (++entries > 20000) { omit(root,"checkpoint_entry_limit"); return; }
      const path = root + "/" + entry.name;
      if (!liveName(project,path)) {
        if (!excluded(project,path)) omit(path,"protected_path");
        continue;
      }
      const target = join(project.root,path);
      try {
        const stat = await lstat(target);
        if (stat.isDirectory()) { await visit(path); continue; }
        if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(target),target)) { omit(path,"linked_or_nonregular_file"); continue; }
        if (!readOnlyLive(project,path) && stat.size <= projectFileLimit(project) && bytes + stat.size <= textLimit) {
          try {
            if (allowsFile(project,path,true) && !binaryAllowed(project,path)) {
              const content = await readText(project.root,path,projectFileLimit(project));
              requireSafeText(content,path,projectFileLimit(project),project);
              bytes += Buffer.byteLength(content);
              files.push({path,target,text:content});
              continue;
            }
          } catch (error) {
            if (isCredentialFinding(error) && error instanceof ContentPolicyError) { omit(path,error.diagnostic.code); continue; }
            if (!(error instanceof BridgeError)) throw error;
          }
        }
        if (hashBytes + stat.size > 512 * 1024 * 1024) { omit(path,"checkpoint_hash_budget"); continue; }
        hashBytes += stat.size;
        const hash = createHash("sha256");
        const handle = await openLiveFile(target,stat);
        let after;
        try {
          for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
          after = await handle.stat();
        } finally { await handle.close(); }
        if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ino !== after.ino) { omit(path,"changed_during_capture"); continue; }
        files.push({path,target,text:null,mediaHash:hash.digest("hex")});
      } catch {
        omit(path,"checkpoint_entry_unavailable");
      }
    }
  }
  for (const root of roots) {
    try { await visit(root); } catch { omit(root,"checkpoint_directory_unavailable"); }
  }
  return files.sort((a,b) => a.path.localeCompare(b.path));
}

// Filesystem access is independent of the formats Bridge can expose or restore.
async function checkLiveContent(project: Project, path: string, target: string, stat: Stats) {
  const limit = projectFileLimit(project);
  if (stat.size > limit) return;
  const handle = await openLiveFile(target,stat);
  try {
    const buffer = Buffer.alloc(stat.size + 1);
    const {bytesRead} = await handle.read(buffer,0,buffer.length,0);
    if (bytesRead !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs)
      throw new BridgeError("Live file changed during access.");
    if (!buffer.subarray(0,bytesRead).includes(0)) {
      try { requireSafeText(new TextDecoder().decode(buffer.subarray(0,bytesRead)),path,limit,project); }
      catch (error) {
        if (isCredentialFinding(error) || !(error instanceof ContentPolicyError)) throw error;
      }
    }
  } finally { await handle.close(); }
}

async function liveTreePolicy(project: Project, roots: string[]) {
  const deny = new Set(denyPaths(project)), readOnly = new Set<string>();
  async function visit(root: string) {
    const directory = join(project.root,root);
    if (!samePath(await realpath(directory),directory)) throw new BridgeError("Direct Mode root or directory is redirected.");
    for await (const entry of await opendir(directory)) {
      const path = root + "/" + entry.name, target = join(project.root,path);
      if (hasWindowsPattern(path)) throw new BridgeError("MXC cannot safely express an exact grant for a path containing pattern characters.");
      if (!liveName(project,path)) { deny.add(target); continue; }
      try {
        const stat = await lstat(target);
        if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
          deny.add(target);
          continue;
        }
        if (readOnlyLive(project,path)) readOnly.add(target);
        if (stat.isDirectory()) { await visit(path); continue; }
        await checkLiveContent(project,path,target,stat);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (isCredentialFinding(error) || ["ENOENT","ENOTDIR","EACCES","EPERM","EBUSY"].includes(code ?? "") ||
            (error instanceof BridgeError && error.message === "Live file changed during access.")) {
          // A disappearing or locked entry may reappear. Deny its exact path rather than trusting its contents.
          deny.add(target);
          continue;
        }
        throw error;
      }
    }
  }
  for (const root of roots) {
    if (!allowsTaskDirectory(project, root) || !liveName(project,root)) throw new BridgeError("Unsafe Direct Mode root.");
    try { await visit(root); }
    catch (error) {
      if (error instanceof BridgeError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      throw new BridgeDiagnosticError("DIRECT_ROOT_UNAVAILABLE","direct_tree_scan",
        "Direct Mode could not scan a configured root.", code);
    }
  }
  return { deny:[...deny], readOnly:[...readOnly].filter(path=>!deny.has(path)) };
}

async function selectedLiveFile(project: Project, path: string, roots: string[], deny: string[]) {
  if (!roots.some(root => within(path,root))) return (await verifiedPath(project,path)).target;
  const target=join(project.root,path);
  if (!liveName(project,path) || deny.some(blocked => inPath(target.replaceAll("\\","/"),blocked.replaceAll("\\","/"))))
    throw new BridgeError("File is denied by Direct Mode policy.");
  const stat=await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(target),target)) throw new BridgeError("Unsafe Direct Mode file.");
  return target;
}

async function externalRuntime(path: string) {
  const root = await checkedRoot(path);
  if (hasWindowsPattern(root) || /(?:^|[\\/])(?:\.git|\.ssh|\.aws|\.codex|\.azure|secrets?|credentials?)(?:[\\/]|$)/i.test(root))
    throw new BridgeError("Invalid or protected runtime root.");
  const profiles = [process.env.USERPROFILE, process.env.LOCALAPPDATA, process.env.APPDATA, stateRoot].filter(Boolean) as string[];
  for (const protectedRoot of profiles) {
    const prefix = protectedRoot.replaceAll("\\", "/").replace(/\/$/,"");
    const candidate = root.replaceAll("\\","/");
    if (samePath(root, protectedRoot) || within(prefix, candidate) || (protectedRoot === stateRoot && within(candidate,prefix)))
      throw new BridgeError("Runtime grants cannot include a user-profile or Bridge state directory.");
  }
  if (root === parse(root).root) throw new BridgeError("A drive cannot be a runtime grant.");
  return root;
}

// A read-only child of a writable directory does not prevent renaming the parent on Windows.
// Keep the full ancestor chain read-only and grant write access only to disjoint siblings.
async function directWriteGrants(project: Project, roots: string[], blocked: string[]) {
  const read: string[] = [], write: string[] = [];
  async function visit(path: string) {
    const target = join(project.root,path);
    if (!liveName(project,path) || blocked.some(entry => samePath(entry,target))) return;
    if (isProjectReadOnlyRoot(project,path)) { read.push(target); return; }
    if (!project.readOnlyRoots.some(root => within(root,path))) { write.push(target); return; }
    read.push(target);
    for await (const entry of await opendir(await checkedRoot(target))) {
      if (entry.isFile() || entry.isDirectory()) await visit(path + "/" + entry.name);
    }
  }
  for (const root of roots) await visit(root);
  return {read,write};
}

export async function directGrants(project: Project, selected: string[], kind: "ask" | "edit" | "review"): Promise<Grants> {
  directPermissionRequired(project, kind);
  const policy = project.directDevelopment!;
  const write = kind === "edit" ? policy.writeRoots : [];
  if (write.some(root => isProjectReadOnlyRoot(project,root))) throw new BridgeError("Direct write root is read-only.");
  if (write.some(root => policy.readRoots.some(read => root.toLowerCase() === read.toLowerCase() || within(root,read) || within(read,root))))
    throw new BridgeError("Live read and write directory grants must be disjoint.");
  if (new Set(selected.map(path => path.toLowerCase())).size !== selected.length)
    throw new BridgeError("Select distinct explicit files.");
  for (const path of selected) if (!policy.files.includes(path) && ![...policy.readRoots,...policy.writeRoots].some(root => within(path, root)))
    throw new BridgeError("Live file is outside the owner-approved scope: " + safePath(path));
  if (write.some((root, index) => write.some((other,i) => i !== index && (root.toLowerCase() === other.toLowerCase() || within(root,other)))))
    throw new BridgeError("Live write roots must be disjoint.");
  // Codex loads root instructions before processing the selected files or starting a turn.
  const instructions = policy.files.filter(path => /^(?:AGENTS\.md|AGENTS\.override\.md)$/i.test(path));
  const explicit = selected.length ? [...new Set([...instructions, ...selected])] : policy.files;
  const readRoots = [...new Set([...policy.readRoots,...(kind === "ask" ? policy.writeRoots : [])])];
  const liveRoots = [...readRoots,...write];
  const tree = await liveTreePolicy(project,liveRoots);
  const fixed = await Promise.all(explicit.map(path => selectedLiveFile(project,path,liveRoots,tree.deny)));
  const runtime = await Promise.all(policy.runtimeRoots.map(externalRuntime));
  const tools = await Promise.all(policy.executableDirectories.map(externalRuntime));
  const read = [...new Set([...fixed,...readRoots.map(root=>join(project.root,root)),...runtime,...tools])].filter(path => !write.some(root => {
    const rel = relative(join(project.root, root), path);
    return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\");
  }));
  const liveWrite = await directWriteGrants(project,write,[...tree.deny,...tree.readOnly]);
  if (kind === "edit" && !liveWrite.write.length) throw new BridgeError("No writable Direct Mode paths remain beside protected project roots.");
  const readable = [...new Set([...read,...tree.readOnly,...liveWrite.read])];
  const readOnly = readable.filter(path => !liveWrite.write.some(target => samePath(target,path)));
  if (!readOnly.length && !liveWrite.write.length) throw new BridgeError("No permitted live files.");
  return {read: readOnly, write: liveWrite.write, deny: tree.deny, path: tools.length ? tools.join(delimiter) : undefined};
}

async function gitIdentity(project: Project): Promise<Identity> {
  const {head,branch} = await requireGitWrite(project);
  const [tracked, work] = await Promise.all([
    gitCommand(project,["ls-files","--stage","-z"]),
    gitCommand(project,["status","--porcelain=v1","-z","--untracked-files=normal","--ignore-submodules=all"]),
  ]);
  return {head, branch, index: checksum(tracked.stdout), status: checksum(work.stdout)};
}

export function reserveLiveProject(root: string, task: string) {
  transaction(() => {
    canReserve(root);
    database().prepare("INSERT INTO direct_reservations VALUES(?,?,?)").run(root,task,process.pid);
  });
}

export function releaseInterruptedProject(task: string) {
  const row=database().prepare("SELECT root,owner FROM direct_reservations WHERE task=?").get(task);
  if (!row) throw new BridgeError("No outstanding direct reservation for this task.");
  const pid=Number(row.owner);
  try { process.kill(pid,0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code==="ESRCH") {
      const removed=database().prepare("DELETE FROM direct_reservations WHERE task=? AND owner=?").run(task,pid);
      if (removed.changes) return {taskId:task,root:row.root,status:"released_by_local_owner"};
    }
  }
  throw new BridgeError("The recorded Bridge owner may still be active.");
}

export function releaseLiveProject(task: string) {
  database().prepare("DELETE FROM direct_reservations WHERE task=? AND owner=?").run(task,process.pid);
}

async function filesystemState(project: Project, omissions: NonNullable<TaskSnapshot["omissions"]>) {
  const files = await collect(project,project.directDevelopment!.writeRoots,omissions);
  const text: FileState = new Map(files.flatMap(file => file.text === null ? [] : [[file.path,file.text]]));
  const media: [string,string][] = files.flatMap(file => file.mediaHash ? [[file.path,file.mediaHash]] : []);
  return {text,media};
}

export async function saveDirectBaseline(id: string, project: Project, expected?: Identity) {
  const identity = await gitIdentity(project);
  if (expected && (identity.head !== expected.head || identity.branch !== expected.branch))
    throw new BridgeError("Git branch or HEAD changed since the preceding direct turn. Start a new task.");
  const omissions: NonNullable<TaskSnapshot["omissions"]> = [];
  const state = await filesystemState(project,omissions);
  const files = [...state.text];
  const confirmed = await gitIdentity(project);
  if (JSON.stringify(identity) !== JSON.stringify(confirmed))
    throw new BridgeError("The checkout changed during baseline capture.");
  const journal: Journal = { identity, files, media:state.media, policyHash: policyHash(project), omissions };
  database().prepare("INSERT INTO direct_journals(task,root,baseline) VALUES(?,?,?)").run(id,project.root,JSON.stringify(journal));
  return journal;
}

export async function finishDirect(id: string, project: Project, before: Journal, outcome: Outcome) {
  const identity = await gitIdentity(project);
  const omissions: NonNullable<TaskSnapshot["omissions"]> = [...(before.omissions ?? [])];
  const state = await filesystemState(project,omissions), after = state.text, prior = new Map(before.files);
  const priorOpaque = new Map(before.media), afterOpaque = new Map(state.media);
  for (const path of new Set([...priorOpaque.keys(),...afterOpaque.keys()])) {
    if (priorOpaque.get(path) !== afterOpaque.get(path)) omissions.push({path:redact(path),reason:"opaque_file_changed",
      beforeSha256:priorOpaque.get(path), afterSha256:afterOpaque.get(path),
      recovery:"The checkpoint records the change by hash. Recover file contents from a local backup."});
  }
  const uniqueOmissions = [...new Map(omissions.map(entry => [entry.path,entry])).values()];
  const paths = [...new Set([...prior.keys(),...after.keys()])].sort();
  const changes = paths.flatMap(path=>{
    if (uniqueOmissions.some(entry => inPath(redact(path),entry.path))) return [];
    const a=prior.get(path)??null,b=after.get(path)??null;
    return a===b?[]:[{path,before:a,after:b}];
  });
  const conflicts = identity.head !== before.identity.head || identity.branch !== before.identity.branch || identity.index !== before.identity.index || JSON.stringify(state.media) !== JSON.stringify(before.media);
  const currentPolicy = (await configuration()).projects.find(p=>p.id===project.id);
  const policyStillMatches = !!currentPolicy && policyHash(currentPolicy) === before.policyHash;
  const snapshot: TaskSnapshot = {changes,omitted:uniqueOmissions.length,...(uniqueOmissions.length ? {omissions:uniqueOmissions} : {})};
  const receipt: Receipt = {identity,checkpointChecksum:checksum(JSON.stringify(snapshot)),
    recoveryAllowed: !omissions.length && !conflicts && policyStillMatches && outcome.error !== "CODEX_TERMINATION_UNCONFIRMED"};
  database().prepare("UPDATE direct_journals SET receipt=? WHERE task=?").run(JSON.stringify(receipt),id);
  return {snapshot, receipt, gitConflict:conflicts};
}

export function lastDirectIdentity(id: string) {
  const entry = database().prepare("SELECT receipt FROM direct_journals WHERE task=?").get(id);
  return entry?.receipt ? (JSON.parse(String(entry.receipt)) as Receipt).identity : undefined;
}

export async function restoreDirect(id: string, project: Project, snapshot: TaskSnapshot, expected: string, apply: boolean) {
  directPermissionRequired(project,"edit");
  const owner = database().prepare("SELECT root,receipt,baseline,restored FROM direct_journals WHERE task=?").get(id);
  if (!owner || !owner.receipt || owner.restored || !samePath(String(owner.root),project.root)) throw new BridgeError("No recoverable direct-task record.");
  const receipt: Receipt = JSON.parse(String(owner.receipt));
  const baseline: Journal = JSON.parse(String(owner.baseline));
  if (!receipt.recoveryAllowed || policyHash(project) !== baseline.policyHash || expected !== receipt.checkpointChecksum || checksum(JSON.stringify(snapshot)) !== expected || !snapshot.changes.length)
    throw new BridgeError("The direct recovery receipt or current owner policy is not valid.");
  const before = snapshot.changes.map(c => [c.path,c.after] as [string,string|null]);
  const after = snapshot.changes.map(c => [c.path,c.before] as [string,string|null]);
  const validate = async () => {
    const actual = await gitIdentity(project);
    if (actual.head !== receipt.identity.head || actual.branch !== receipt.identity.branch || actual.index !== receipt.identity.index)
      throw new BridgeError("Git HEAD, branch, or index changed since the direct task.");
    const omissions: NonNullable<TaskSnapshot["omissions"]> = [];
    const state = await filesystemState(project,omissions);
    if (omissions.length) throw new BridgeError("The live checkout contains entries that cannot be verified.");
    if (JSON.stringify(state.media) !== JSON.stringify(baseline.media)) throw new BridgeError("Live resources changed since the direct task.");
    const conflicts = before.filter(([path,text]) => (state.text.get(path)??null)!==text).map(([path])=>path);
    if (conflicts.length) throw new BridgeError("Live-file conflict: " + conflicts.join(", "));
  };
  if (!apply) {
    await validate();
    return { taskId:id, checkpointChecksum:expected, status:"preview", files:snapshotFiles(snapshot) };
  }
  const lock= "restore:" + id;
  reserveLiveProject(project.root,lock);
  let mutated = false;
  try {
    await validate();
    mutated = true;
    await writeProjectFiles(project,before,after);
    database().prepare("UPDATE direct_journals SET restored=? WHERE task=? AND restored IS NULL").run(Date.now(),id);
    releaseLiveProject(lock);
    return {taskId:id,status:"restored",checkpointChecksum:expected};
  } catch (error) {
    if (!mutated) releaseLiveProject(lock);
    throw error;
  }
}

export async function inspectDirect(project: Project, files: string[]) {
  const results = [];
  const policy = project.directDevelopment, enabled = !!policy?.readOnly && windows;
  const roots = [...new Set([...(policy?.readRoots ?? []),...(policy?.writeRoots ?? [])])];
  if (enabled && files.length) denyPaths(project);
  for (const path of files) {
    try {
      const root = roots.find(root => within(path,root));
      if (!enabled || (!policy?.files.includes(path) && !root))
        throw new BridgeError("File outside direct policy.");
      if (root) {
        if (!allowsTaskDirectory(project,root) || !liveName(project,root) || !liveName(project,path))
          throw new BridgeError("File is denied by Direct Mode policy.");
        const parts = path.split("/");
        for (let length = root.split("/").length; length < parts.length; length++) {
          const directory = join(project.root,...parts.slice(0,length));
          const stat = await lstat(directory);
          if (!stat.isDirectory() || !samePath(await realpath(directory),directory))
            throw new BridgeError("Unsafe Direct Mode parent directory.");
        }
        const target = join(project.root,path);
        const stat = await lstat(target);
        if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(target),target))
          throw new BridgeError("Unsafe Direct Mode file.");
        await checkLiveContent(project,path,target,stat);
      } else {
        await verifiedPath(project,path);
      }
      results.push({ path, available: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      results.push({ path, available: false, reason: code === "ENOENT" ? "missing_file" :
        code === "EACCES" || code === "EPERM" ? "access_denied" : error instanceof BridgeError ? "project_policy" : "unavailable" });
    }
  }
  return { projectId: project.id, workingDirectory: project.root, enabled, writeEnabled: enabled && !!policy?.writeRoots.length,
    writerReservation: database().prepare("SELECT task AS taskId FROM direct_reservations WHERE root=?").get(project.root) ?? null,
    sandbox: "mxc", policy: { readRoots: policy?.readRoots ?? [], writeRoots: policy?.writeRoots ?? [],
      excludedPaths: policy?.excludedPaths ?? [], readOnlyPaths: policy?.readOnlyPaths ?? [],
      executableDirectories: policy?.executableDirectories ?? [], network: false, approvals: "never" }, files: results };
}

const artifactTypes = new Map([
  ["json","application/json"], ["jsonl","application/x-ndjson"], ["ndjson","application/x-ndjson"],
  ["md","text/markdown"], ["markdown","text/markdown"], ["txt","text/plain"], ["log","text/plain"],
  ["csv","text/csv"], ["html","text/html"], ["htm","text/html"],
  ["png","image/png"], ["jpg","image/jpeg"], ["jpeg","image/jpeg"],
]);
const artifactType = (path: string) => artifactTypes.get(path.split(".").at(-1)?.toLowerCase() ?? "");
const protectedArtifact = /(?:^|\/)(?:[^/]*(?:password|credential|private[-_]?key|access[-_]?token|refresh[-_]?token|api[-_]?key)[^/]*|(?:token|cookies?|accounts?|keychain|shadow|passwd|firebase-adminsdk|google-services|service[-_]?account)(?:[._-][^/]*)?)(?:\/|$)/i;
const validArtifactName = (project: Project, path: string) => liveName(project,path) && !protectedArtifact.test(path) && redact(path) === path;
function artifactDenied() {
  return new BridgeDiagnosticError("ARTIFACT_ACCESS_DENIED","artifact_policy","This path is outside the owner-approved MCP artifact policy.");
}
async function artifactDirectory(project: Project, path: string) {
  let directory = await checkedRoot(project.root);
  for (const component of path.split("/")) {
    directory=join(directory,component);
    const stat=await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(await realpath(directory),directory)) throw artifactDenied();
  }
  return directory;
}

export async function listLocalArtifacts(project: Project, path: string | undefined, after: string | undefined, limit: number) {
  const roots=project.mcpArtifactRoots.filter(root=>validArtifactName(project,root)).sort();
  if (!path) return {projectId:project.id,roots,entries:[],nextAfter:null};
  if (!validArtifactName(project,path) || !roots.some(root=>inPath(path,root))) throw artifactDenied();
  const directory=await artifactDirectory(project,path);
  const entries: {name:string;path:string;kind:"directory"|"file";bytes?:number;mimeType?:string}[]=[];
  for await (const entry of await opendir(directory)) {
    if (after!==undefined && entry.name<=after) continue;
    const relative=path+"/"+entry.name;
    if (!validArtifactName(project,relative)) continue;
    const mimeType=artifactType(relative);
    if (!entry.isDirectory() && (!entry.isFile() || !mimeType)) continue;
    const target=join(directory,entry.name);
    const info=await lstat(target);
    if (info.isSymbolicLink() || !samePath(await realpath(target),target)) continue;
    if (info.isDirectory()) entries.push({name:entry.name,path:relative,kind:"directory"});
    else if (info.isFile() && info.nlink===1 && mimeType)
      entries.push({name:entry.name,path:relative,kind:"file",bytes:info.size,mimeType});
    entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
    if (entries.length>limit+1) entries.pop();
  }
  await artifactDirectory(project,path);
  const hasMore=entries.length>limit;
  if (hasMore) entries.pop();
  return {projectId:project.id,path,roots,entries,nextAfter:hasMore?entries.at(-1)!.name:null};
}

export async function readLocalArtifact(project: Project, path: string, offset: number, limit: number, expectedSha256?: string) {
  const policy=project.directDevelopment;
  const mimeType=artifactType(path);
  const root=project.mcpArtifactRoots.find(root=>within(path,root) && validArtifactName(project,root));
  const legacy=policy?.readOnly && project.mcpArtifactFiles.includes(path) &&
    (mimeType==="application/json" || mimeType==="image/png") &&
    [...policy.readRoots,...policy.writeRoots].some(root=>within(path,root) && allowsTaskDirectory(project,root) && liveName(project,root));
  if (!mimeType || !validArtifactName(project,path) || !(root || legacy)) throw artifactDenied();
  const parent=path.split("/").slice(0,-1).join("/");
  await artifactDirectory(project,parent);
  if (offset>0 && !expectedSha256) throw new BridgeError("Pass expectedSha256 when requesting additional pages.");
  const budget=mimeType.startsWith("image/") ? 4*1024*1024 : root ? 32*1024*1024 : 4*1024*1024;
  const data=await readPhysicalFile(join(project.root,path),budget,path);
  await artifactDirectory(project,parent);
  const sha256=sha(data);
  if (expectedSha256 && expectedSha256!==sha256) throw new BridgeError("The artifact changed. Request its first page again.");
  const metadata={projectId:project.id,path,sha256,bytes:data.length};
  if (mimeType==="image/jpeg") {
    if (offset!==0) throw new BridgeError("Images are returned in a single image block.");
    return {metadata:{...metadata,mimeType},image:jpegWithoutMetadata(data).toString("base64")};
  }
  if (mimeType==="image/png") {
    if (offset!==0) throw new BridgeError("PNG artifacts are returned in a single image block.");
    if (data.length<33 || data.subarray(0,8).toString("hex")!=="89504e470d0a1a0a" ||
        data.readUInt32BE(8)!==13 || data.toString("ascii",12,16)!=="IHDR")
      throw new BridgeError("The artifact is not a supported PNG.");
    const width=data.readUInt32BE(16),height=data.readUInt32BE(20);
    if (!width || !height || width>4096 || height>4096) throw new BridgeError("PNG exceeds the allowed dimensions.");
    // Keep pixel data and transparency. Leave embedded comments and EXIF metadata local.
    const chunks=[data.subarray(0,8)];
    let ended=false, hasPixels=false;
    for (let start=8;start+12<=data.length;) {
      const size=data.readUInt32BE(start),kind=data.toString("latin1",start+4,start+8),end=start+12+size;
      if (end>data.length || !/^[A-Za-z]{4}$/.test(kind) || (kind==="IHDR" && start!==8))
        throw new BridgeError("Invalid PNG chunk.");
      if (["IHDR","PLTE","tRNS","IDAT","IEND"].includes(kind)) chunks.push(data.subarray(start,end));
      else if (/^[A-Z]/.test(kind)) throw new BridgeError("Unsupported critical PNG chunk.");
      if (kind==="IDAT") hasPixels=true;
      if (kind==="IEND") { ended=size===0 && end===data.length; break; }
      start=end;
    }
    if (!ended || !hasPixels) throw new BridgeError("Incomplete PNG artifact.");
    return {metadata:{...metadata,mimeType:"image/png",width,height},image:Buffer.concat(chunks).toString("base64")};
  }
  let text:string;
  try {
    text=new TextDecoder("utf-8",{fatal:true}).decode(data);
    if (!root && mimeType==="application/json") JSON.parse(text);
  } catch { throw new BridgeError("Report is not valid UTF-8 or has invalid legacy JSON."); }
  requireSafeText(text,path,budget,project);
  if (root && mimeType==="application/x-ndjson") requireSafeText(text,path+".json",budget);
  if (root && mimeType!=="application/json" && mimeType!=="application/x-ndjson" && redact(text)!==text)
    throw new BridgeDiagnosticError("ARTIFACT_CONTENT_PROTECTED","artifact_policy","This report contains protected credential-like data.");
  if (root && mimeType==="text/csv" && /(?:^|[,;])\s*"?[\w-]*(?:password|passwd|secret|credential|(?:api|private)[_-]?key|(?:access|refresh|auth)[_-]?token|authorization)"?\s*(?=[,;]|$)/i.test(text.split(/\r?\n/,1)[0]))
    throw new BridgeDiagnosticError("ARTIFACT_CONTENT_PROTECTED","artifact_policy","This CSV has a protected credential column.");
  if (offset>text.length || /^[\uDC00-\uDFFF]$/.test(text.charAt(offset))) throw new BridgeError("Invalid text page offset.");
  let end=Math.min(offset+limit,text.length);
  if (/^[\uDC00-\uDFFF]$/.test(text.charAt(end))) end++;
  return {metadata:{...metadata,mimeType,text:text.slice(offset,end),
    offset,nextOffset:end<text.length?end:null,totalCharacters:text.length}};
}


// Strip APP and comment segments, including between progressive scans.
function jpegWithoutMetadata(data: Buffer) {
  const invalid=()=>new BridgeError("Invalid or oversized JPEG artifact.");
  if (data.length<4 || data.readUInt16BE(0)!==0xffd8) throw invalid();
  const chunks=[data.subarray(0,2)];
  let pos=2, scanning=false, dimensions=false, hasScan=false;
  while (pos<data.length) {
    if (scanning) {
      const start=pos;
      while (pos<data.length) {
        const marker=data.indexOf(255,pos);
        if (marker<0) throw invalid();
        pos=marker;
        while (data[pos]===255) pos++;
        if (data[pos]===0 || (data[pos]>=0xd0 && data[pos]<=0xd7)) { pos++; continue; }
        pos=marker;
        break;
      }
      chunks.push(data.subarray(start,pos));
      scanning=false;
    }
    const start=pos;
    if (data[pos]!==255) throw invalid();
    while (data[pos]===255) pos++;
    const type=data[pos++];
    if (type===0xd9 && pos===data.length && dimensions && hasScan)
      return Buffer.concat([...chunks,data.subarray(start,pos)]);
    if (!type || pos+2>data.length || !((type>=0xe0 && type<=0xef) || [0xfe,0xc0,0xc1,0xc2,0xc4,0xda,0xdb,0xdd].includes(type))) throw invalid();
    const length=data.readUInt16BE(pos);
    if (length<2 || pos+length>data.length) throw invalid();
    if ([0xc0,0xc1,0xc2].includes(type)) {
      if (dimensions || length<8 || data[pos+2]!==8) throw invalid();
      const height=data.readUInt16BE(pos+3), width=data.readUInt16BE(pos+5);
      if (!width || !height || width>4096 || height>4096) throw invalid();
      dimensions=true;
    }
    pos+=length;
    if (!(type>=0xe0 && type<=0xef) && type!==0xfe) chunks.push(data.subarray(start,pos));
    if (type===0xda) scanning=hasScan=true;
  }
  throw invalid();
}
