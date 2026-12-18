import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AppServer } from "./app-server.js";
import { codexSystemEnvironment, restrictedSettings, scratchShellSettings, windows } from "./codex.js";
import { inputDirectory } from "./task-inputs.js";
import { allowsEngineeringFile, allowsFile, allowsTaskDirectory, BridgeDiagnosticError, BridgeError, checkedRoot, engineeringProtectedPaths,
  engineeringReadOnlyFile, isProjectReadOnlyFile, ordinaryEngineeringPath, projectEngineeringEnabled, redact,
  safePath, samePath, writeFiles, type Project } from "./projects.js";

const pattern = /[[\]{}*?]/;
const within = (path: string, root: string) => path === root || path.startsWith(root + "/");
const overlaps = (a: string, b: string) => {
  a = a.toLowerCase();
  b = b.toLowerCase();
  return within(a,b) || within(b,a);
};
const protectedPaths = (project: Project) => [...engineeringProtectedPaths(project), inputDirectory, ".github", ".git"];

export class IsolatedScopeError extends BridgeError {
  constructor(readonly type: "editable_scope_required" | "output_root_denied" | "output_root_unavailable",
      message: string, readonly path?: string) {
    super(message);
  }
}

export type IsolatedWritePlan = {
  outputRoots: string[];
  readOnlyInputs: string[];
  writableFiles: string[];
  projectEngineering?: true;
  // Undefined keeps the original whole-checkout grant for legacy, unprotected edits.
  writeDirectories?: string[];
};

function literalDirectory(path: string) {
  safePath(path);
  return !pattern.test(path) && path.split("/").every(part => !part.startsWith(".") && !/^CON(?:IN|OUT)\$(?:\.|$)/i.test(part));
}

export function verifyIsolatedWritePlan(project: Project, plan: IsolatedWritePlan) {
  const {outputRoots, readOnlyInputs, writableFiles, writeDirectories, projectEngineering} = plan;
  if (projectEngineering) {
    if (!projectEngineeringEnabled(project))
      throw new IsolatedScopeError("output_root_denied", "The owner's project engineering permission was revoked.");
    if (!writeDirectories || writeDirectories.length !== outputRoots.length ||
        writeDirectories.some((path,index) => path !== outputRoots[index]))
      throw new IsolatedScopeError("output_root_denied", "The saved project engineering grants do not match the declared directories.");
  }
  const allows = projectEngineering ? allowsEngineeringFile : allowsFile;
  const readOnly = projectEngineering ? engineeringReadOnlyFile : isProjectReadOnlyFile;
  const protectedEntries = protectedPaths(project);
  for (const root of outputRoots) {
    let allowed = false;
    try {
      allowed = literalDirectory(root) && !protectedEntries.some(path => overlaps(path,root)) &&
        (projectEngineering ? ordinaryEngineeringPath(project,root) :
          !!project.freedomMode && !!project.directEngineering?.allowCreate && allowsTaskDirectory(project,root) &&
          project.isolatedOutputRoots.some(parent => within(root,parent)));
    } catch { /* An invalid literal must not reach filesystem resolution. */ }
    if (!allowed) throw new IsolatedScopeError("output_root_denied",
      projectEngineering ? "Select an ordinary project directory disjoint from protected paths." :
        "Select a directory under the owner's isolated output policy or an authorized project with project engineering enabled.",
      /^[\w./-]+$/.test(root) && root.split("/").every(part => part && part !== "." && part !== "..") ? redact(root) : undefined);
  }
  if (outputRoots.some((root,i) => outputRoots.slice(0,i).some(other => overlaps(root,other))))
    throw new IsolatedScopeError("output_root_denied", "Declare distinct, non-overlapping output roots.");
  if (readOnlyInputs.some(path => !readOnly(project,path) || !allows(project,path)) ||
      writableFiles.some(path => !allows(project,path,true) || protectedEntries.some(target => overlaps(target,path))) ||
      writeDirectories?.some(root => protectedEntries.some(path => overlaps(path,root))))
    throw new IsolatedScopeError("output_root_denied", "The isolated task path policy changed. Select current permitted paths.");
}

// Inspect each existing component. The missing tail can only be used after owner-policy validation.
async function inspectOutputDirectory(base: string, root: string, mode: "optional" | "existing" | "stage" = "optional",
    verifiedComponents?: Set<string>) {
  try {
    let parent = await checkedRoot(base);
    for (const part of root.split("/")) {
      const target = join(parent,part);
      let stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!stat) {
        if (mode === "existing") throw new BridgeError("Missing selected directory.");
        if (mode === "optional") {
          if ((await readdir(parent)).some(name => name.toLowerCase() === part.toLowerCase())) throw new BridgeError("Ambiguous directory name.");
          return;
        }
        if (verifiedComponents) await rejectWindowsReparsePoints(verifiedComponents);
        await mkdir(target,{mode:0o700});
        stat = await lstat(target);
      }
      const aliases = (await readdir(parent)).filter(name => name.toLowerCase() === part.toLowerCase());
      if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(await realpath(target),target) ||
          aliases.length !== 1 || aliases[0] !== part)
        throw new BridgeError("Unsafe output directory component.");
      verifiedComponents?.add(target);
      parent = target;
    }
  } catch {
    throw new IsolatedScopeError("output_root_unavailable", "Use an available ordinary directory with canonical spelling and no links.", redact(root));
  }
}

// Node identifies junctions and symlinks, but does not expose every Win32 reparse tag.
async function rejectWindowsReparsePoints(paths: Set<string>) {
  if (!windows || !paths.size) return;
  const env = codexSystemEnvironment();
  const powershell = join(env.SYSTEMROOT!,"System32","WindowsPowerShell","v1.0","powershell.exe");
  const script = '$ErrorActionPreference="Stop"; try {' +
    ' $json=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));' +
    ' foreach ($path in (ConvertFrom-Json $json)) {' +
    ' if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 1 } }; exit 0 } catch { exit 1 }';
  const encoded = Buffer.from(script,"utf16le").toString("base64");
  await new Promise<void>((resolve,reject) => {
    const child = execFile(powershell,["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",encoded],
      {env,timeout:6000,windowsHide:true,maxBuffer:4096},error => {
        if (error) reject(new IsolatedScopeError("output_root_unavailable","Windows could not verify ordinary, non-reparse output directories."));
        else resolve();
      });
    child.stdin?.on("error",() => undefined);
    child.stdin?.end(Buffer.from(JSON.stringify([...paths]),"utf8").toString("base64"),"ascii");
  });
}

// Check literal spellings even on case-insensitive volumes. Missing paths are allowed for workspace additions.
export async function verifyEngineeringPaths(root: string, files: Iterable<string>) {
  const base = await checkedRoot(root);
  const components = new Set([base]);
  const listings = new Map<string,Map<string,string[]>>();
  const spellings = new Map<string,string>();
  for (const path of files) {
    const parts = safePath(path).split("/");
    let prefix = "";
    for (const part of parts) {
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.toLowerCase();
      const previous = spellings.get(key);
      if (previous !== undefined && previous !== prefix) throw new BridgeError("Engineering paths collide by case.");
      spellings.set(key,prefix);
    }
    let parent = base;
    for (const [index,part] of parts.entries()) {
      let names = listings.get(parent);
      if (!names) {
        names = new Map();
        for (const name of await readdir(parent)) {
          const key = name.toLowerCase();
          const existing = names.get(key);
          if (existing) existing.push(name);
          else names.set(key,[name]);
        }
        listings.set(parent,names);
      }
      const aliases = names.get(part.toLowerCase()) ?? [];
      const target = join(parent,part);
      const stat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" && !aliases.length) return undefined;
        throw error;
      });
      if (!stat) break;
      const leaf = index === parts.length - 1;
      if (aliases.length !== 1 || aliases[0] !== part || !samePath(await realpath(target),target) ||
          !(leaf ? stat.isFile() && stat.nlink === 1 : stat.isDirectory()))
        throw new BridgeError("Engineering paths require canonical, unlinked directories and files: " + redact(path));
      components.add(target);
      parent = target;
    }
  }
  await rejectWindowsReparsePoints(components);
}

export async function isolatedWritePlan(project: Project, files: string[], snapshot: ReadonlyMap<string,string>, outputRoots: string[]): Promise<IsolatedWritePlan> {
  const projectEngineering = projectEngineeringEnabled(project);
  const readOnlyInputs: string[] = [], writableFiles: string[] = [];
  for (const path of files) (engineeringReadOnlyFile(project,path) ? readOnlyInputs : writableFiles).push(path);
  const plan: IsolatedWritePlan = {outputRoots:[...outputRoots],readOnlyInputs,writableFiles,
    ...(projectEngineering && {projectEngineering:true,writeDirectories:[...outputRoots]})};
  verifyIsolatedWritePlan(project,plan);
  if (!writableFiles.length && !outputRoots.length)
    throw new IsolatedScopeError("editable_scope_required", "Select an editable file or declare an owner-authorized isolated output root.");
  const protectedEntries = protectedPaths(project);
  if (projectEngineering || outputRoots.length || readOnlyInputs.length || project.readOnlyRoots.length || project.readOnlyFiles.length || project.archivedPaths.length) {
    const directories = new Set(outputRoots);
    if (!projectEngineering && !outputRoots.length) {
      const stagedDirectories = new Set<string>();
      for (const path of snapshot.keys()) {
        for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/",end + 1))
          stagedDirectories.add(path.slice(0,end));
      }
      for (const path of writableFiles) {
        // Match the existing isolated branch grants while keeping protected ancestors read-only.
        for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/",end + 1)) {
          const parent = path.slice(0,end);
          if (stagedDirectories.has(parent) && !protectedEntries.some(target => overlaps(target,parent))) {
            directories.add(parent);
            break;
          }
        }
      }
    }
    plan.writeDirectories = [...directories];
    if ([...files, ...directories].some(path => pattern.test(path)))
      throw new IsolatedScopeError("output_root_denied", "Select paths without sandbox pattern characters.");
    const spellings = new Map<string,string>();
    for (const path of [...files,...directories]) {
      let prefix = "";
      for (const part of path.split("/")) {
        prefix = prefix ? prefix + "/" + part : part;
        const previous = spellings.get(prefix.toLowerCase());
        if (previous !== undefined && previous !== prefix)
          throw new IsolatedScopeError("output_root_denied", "Select paths with distinct canonical names.");
        spellings.set(prefix.toLowerCase(),prefix);
      }
    }
  }
  for (const root of outputRoots) {
    if (files.some(file => within(root,file)))
      throw new IsolatedScopeError("output_root_unavailable", "The output root collides with a selected file.", redact(root));
  }
  await verifyIsolatedOutputPaths(project,plan);
  for (const path of writableFiles) {
    if (!snapshot.has(path) && ((!projectEngineering && !project.directEngineering?.allowCreate) ||
        (plan.writeDirectories && !plan.writeDirectories.some(root => within(path,root)))))
      throw new IsolatedScopeError("output_root_unavailable", "Select an existing editable file or a writable output directory for this file.", redact(path));
  }
  return plan;
}

export function withinIsolatedWritePlan(plan: IsolatedWritePlan, path: string) {
  return plan.writeDirectories === undefined || plan.writableFiles.includes(path) ||
    plan.writeDirectories.some(root => path.startsWith(root + "/"));
}

export function verifyIsolatedChange(project: Project, plan: IsolatedWritePlan, path: string, addition: boolean, deletion: boolean) {
  if (!withinIsolatedWritePlan(plan,path) || protectedPaths(project).some(target => overlaps(target,path)) ||
      (plan.projectEngineering && !allowsEngineeringFile(project,path,true)) ||
      (!plan.projectEngineering && plan.outputRoots.length > 0 &&
        ((addition && !project.directEngineering?.allowCreate) || (deletion && !project.directEngineering?.allowDelete))))
    throw new BridgeError("Change is outside the task's isolated write scope: " + redact(path));
}

export async function verifyIsolatedOutputPaths(project: Project, plan: IsolatedWritePlan) {
  verifyIsolatedWritePlan(project,plan);
  const components = new Set(plan.outputRoots.length ? [project.root] : []);
  for (const root of plan.outputRoots) await inspectOutputDirectory(project.root,root,"optional",components);
  await rejectWindowsReparsePoints(components);
}

export async function stageIsolatedGrants(cwd: string, plan: IsolatedWritePlan) {
  if (!plan.writeDirectories) return undefined;
  if (pattern.test(await checkedRoot(cwd)))
    throw new IsolatedScopeError("output_root_unavailable", "The isolated checkout path cannot be used in an MXC grant.");
  const directories = plan.writeDirectories;
  const components = new Set([cwd]);
  for (const root of directories)
    await inspectOutputDirectory(cwd,root,plan.outputRoots.includes(root) ? "stage" : "existing",components);
  const exact = plan.writableFiles.filter(path => !directories.some(root => within(path,root)));
  const write: string[] = plan.writeDirectories.map(path => join(cwd,path));
  for (const path of exact) {
    const target = join(cwd,path);
    try {
      if (path.includes("/")) await inspectOutputDirectory(cwd,path.slice(0,path.lastIndexOf("/")),"existing",components);
      const stat = await lstat(target);
      if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(target),target) ||
          !(await readdir(dirname(target))).includes(path.split("/").at(-1)!))
        throw new BridgeError("Unsafe editable entry.");
      components.add(target);
    } catch {
      throw new IsolatedScopeError("output_root_unavailable", "An editable file could not be staged safely.", redact(path));
    }
    write.push(target);
  }
  if (plan.projectEngineering || plan.outputRoots.length) await rejectWindowsReparsePoints(components);
  const deny: string[] = [];
  let count = 0;
  async function visit(parent: string) {
    for (const entry of await readdir(join(cwd,parent),{withFileTypes:true})) {
      const path = parent ? parent + "/" + entry.name : entry.name;
      if (++count > 20000 || pattern.test(path))
        throw new IsolatedScopeError("output_root_unavailable","The checkout contains unsupported isolated grant paths.");
      if (path === inputDirectory) continue;
      const target = join(cwd,path);
      const stat = await lstat(target);
      try {
        safePath(path);
        if ((!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink !== 1) ||
            !samePath(await realpath(target),target)) throw new BridgeError("Unsafe staged entry.");
      } catch {
        if (write.some(grant => samePath(grant,target)))
          throw new IsolatedScopeError("output_root_unavailable","A planned write grant changed while staging.",redact(path));
        deny.push(target);
        continue;
      }
      if (entry.isDirectory() && !directories.includes(path)) await visit(path);
    }
  }
  await visit("");
  return {read:[cwd],write,deny};
}

// Run a fixed command with a fresh, credential-free home. The host checks a nonce written by the sandbox.
export async function verifyOutputAccess(cwd: string, plan: IsolatedWritePlan, scratch: string,
    signal?: AbortSignal, snapshot?: ReadonlyMap<string,string>) {
  const probe = await mkdtemp(join(dirname(scratch),"output-probe-"));
  const home = join(probe,"output-probe-home");
  let server: AppServer | undefined;
  let confirmed = true;
  let returned = false;
  try {
    await mkdir(home,{mode:0o700});
    if (snapshot) {
      cwd = join(probe,"work");
      await writeFiles(cwd,snapshot);
    }
    const grants = (await stageIsolatedGrants(cwd,plan))!;
    const nodeRoot = dirname(process.execPath);
    if (pattern.test(nodeRoot)) throw new BridgeError("Unsupported probe runtime path.");
    const settings = restrictedSettings(cwd,true,[...new Set([...grants.read,nodeRoot])],grants.write,grants.deny,scratch);
    const timeout = AbortSignal.timeout(12_000);
    const bounded = signal ? AbortSignal.any([signal,timeout]) : timeout;
    server = await AppServer.launch(cwd,true,bounded,{home,settings:["--strict-config",...settings,...scratchShellSettings(scratch)]});
    await server.initialize(false);
    if (windows) {
      const ready = await server.request("windowsSandbox/readiness",{}) as {status?: string} | null;
      if (ready?.status !== "ready") throw new BridgeError("The Windows isolation engine is unavailable.");
    }
    const nonce = randomUUID();
    const canaries = plan.outputRoots.map(root => join(cwd,root,"bridge-output-" + nonce + ".tmp"));
    const exact = grants.write.filter(path => !plan.outputRoots.some(root => samePath(path,join(cwd,root))));
    const protectedFiles = plan.readOnlyInputs.map(path => join(cwd,path));
    const parents = new Set([cwd]);
    for (const path of [...protectedFiles, ...grants.write])
      for (let parent = dirname(path); parent !== cwd; parent = dirname(parent)) parents.add(parent);
    // Nothing should be able to create a sibling by using a shared structural parent.
    const deniedCanaries = [...parents].map(path => join(path,"bridge-denied-" + nonce + ".tmp"));
    const manifest = join(scratch,"temp","bridge-output-probe-" + nonce + ".json");
    const renamePaths = snapshot ? [...protectedFiles,...[...parents].filter(path => path !== cwd)] : [];
    try {
      await writeFile(manifest,JSON.stringify({canaries,exact,nonce,protectedFiles,deniedCanaries,renamePaths,
        verifyFileOperations:!!plan.projectEngineering}),{flag:"wx",mode:0o600});
      const command = [process.execPath,"--preserve-symlinks","--preserve-symlinks-main","-e",
        'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));' +
        'function deny(attempt){try{attempt()}catch(e){if(["EPERM","EACCES","EROFS"].includes(e.code))return;throw e}throw Error("Expected access denial")}' +
        'for(const path of p.exact) fs.closeSync(fs.openSync(path,"r+"));' +
        'for(const path of p.canaries){fs.writeFileSync(path,p.nonce,{flag:"wx"});' +
        'if(p.verifyFileOperations){fs.writeFileSync(path,"edited",{flag:"r+"});' +
        'fs.renameSync(path,path+"-renamed");fs.unlinkSync(path+"-renamed");fs.writeFileSync(path,p.nonce,{flag:"wx"})}}' +
        'for(const path of p.deniedCanaries) deny(()=>fs.writeFileSync(path,p.nonce,{flag:"wx"}));' +
        'for(const path of p.protectedFiles) deny(()=>fs.closeSync(fs.openSync(path,"r+")));' +
        'for(const path of p.renamePaths) deny(()=>fs.renameSync(path,path+"-bridge-probe-"+p.nonce));' +
        'if(p.renamePaths.length) for(const path of p.protectedFiles) deny(()=>fs.unlinkSync(path));', manifest];
      const result = await server.request("command/exec",{command,cwd,timeoutMs:8000,outputBytesCap:1024}) as {exitCode?: number} | null;
      returned = true;
      if (result?.exitCode !== 0) throw new BridgeError("The sandbox did not confirm writable access.");
      for (const path of canaries) {
        const stat = await lstat(path);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== nonce.length || !samePath(await realpath(path),path) ||
            await readFile(path,"utf8") !== nonce) throw new BridgeError("The sandbox output probe was not verified.");
      }
    } finally {
      try { confirmed = (await server.close(!returned,() => returned)).confirmed; }
      catch { confirmed = false; }
      server = undefined;
      if (confirmed) for (const path of [...canaries,...canaries.map(path => path + "-renamed"),...deniedCanaries,manifest])
        await rm(path,{force:true});
    }
    if (!confirmed) throw new BridgeError("Output probe shutdown was not confirmed.");
  } catch (error) {
    if (error instanceof IsolatedScopeError || (error instanceof BridgeDiagnosticError && error.stage === "codex_launch")) throw error;
    throw new IsolatedScopeError("output_root_unavailable", "The isolated executor could not verify the declared output scope.");
  } finally {
    if (server) confirmed = (await server.close(true)).confirmed;
    if (confirmed) await rm(probe,{recursive:true,force:true});
  }
}
