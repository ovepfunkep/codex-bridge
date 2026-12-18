import { cam05Mode, cam05Overlay, cam05DevelopmentHash, cam05AndroidAbi, cam05Output, cam05ResultPath, cam05Sdk, cam05SourceHash, isCam05Recipe, nativeProjectText } from "./native-source.js";
import { directGrants } from "./direct-development.js";
import { captureTaskCheck, type TaskCheckReceipt } from "./task-check.js";
import { readExactFile, validateFreedomMedia } from "./structural-files.js";
import { spawn } from "node:child_process";
import { operationChanged, waitForOperation } from "./operation-wait.js";
import { cancelCheckRun, CompletionWrites, confirmCheckCleanup, finishCheck, insertCheckRun } from "./operation-stores.js";
import { log } from "./codex.js";
import { createHash, randomUUID } from "node:crypto";
import { npmDependencyPlan } from "./npm-dependencies.js";
import { checkedSdkInputs, provisionDockerDependencies, provisionWindowsDependencies, sdkInputsForCheck } from "./dependency-cache.js";
import { freemem } from "node:os";
import { lstat, mkdir, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { publishFile } from "./file-publication.js";
import type { BrowserPreview } from "./browser-preview.js";
import { junitReport } from "./check-reports.js";
import { browserCheckTimeout, browserRecipe, browserSelection, lastBrowserRun } from "./browser-check.js";
import { readCheckpointBlob, type BlobRef } from "./checkpoint-blobs.js";
import { checkCam05Kit, commandExecutor, prepareCommandCheck, recipes as commandRecipes, runCommandCheck, type NativeExecutor } from "./check-command.js";
import { basename, join } from "node:path";
import type { z } from "zod";
import { checkWorkspace, database, prepareProjectCheck, readWorkspaceSource, transaction } from "./engineering.js";
import { enforceBudget, projectBudgets } from "./projects.js";
import { gitCommand, gitTarget } from "./git-workflow.js";
import { allowsEngineeringFile, workspaceWriteEnabled, allowsFile, BridgeError, BridgeDiagnosticError, ContentPolicyError, buildRecipe, checkedRoot, configuration, freedomMediaPath, isArchivedPath, pickProject, redact, requireSafeText, safePath, samePath, stateRoot, workspaceExportRoot, writeFiles,
  type Project } from "./projects.js";

type Recipe = z.infer<typeof buildRecipe>;
// Older schedulers select only the legacy queued state and must never claim new jobs.
const currentQueue = "queued_v2";
const isQueued = (state: string) => state === "queued" || state === currentQueue;
type State = "queued" | typeof currentQueue | "running" | "completed" | "failed" | "cancelled" | "timed_out" | "unavailable";
type Selection = z.infer<typeof browserSelection>;
type Target = ({ projectId: string; checkId: string; expectedHead: string } |
  { workspaceId: string; checkId: string; revision?: number; preview?: BrowserPreview }) & { selection?: Selection; executionMode?: "direct" | "isolated" };
type Spec = { nativeMode?: "development" | "reviewed"; nativeSourceHash?: string; executionMode?: "direct" | "isolated"; checkId: string; head: string | null; revision: number | null; recipe?: Recipe; enginePath?: string; executorHash?: string;
  taskId?: string;
  backend?: "app-server" | "docker"; preview?: { screenshots: number }; previewRequest?: BrowserPreview; selection?: Selection;
  profileRunId?: string; profileId?: string; requiresCheckRunIds?: string[]; profileSourceHash?: string };
type Row = { id: string; project: string; root: string; workspace: string | null; spec: string; state: State;
  requested: number; started: number | null; finished: number | null; pid: number | null; cancelled: number;
  result: string | null; stdout: string | null; stderr: string | null };
type DockerExecutor = { kind: "docker"; executable: string; dockerConfig: string; imageId: string;
  android?: { mode: "native" | "capacitor"; layout: "standard" | "fableshot"; instrumented: boolean } };
type Executor = DockerExecutor | NativeExecutor;
type Artifact = { name: string; bytes: number; checksum: string; createdAt: string; sourceHash: string; head: string | null };
const jobs = new Map<string, Promise<void>>();
const completionWrites = new CompletionWrites();
const logLimit = 256 * 1024;
const artifactLimit = 96 * 1024 * 1024;
const retentionLimit = 16 * 1024 * 1024 * 1024;
const gib = 1024 ** 3;
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const container = (id: string) => "codex-bridge-check-" + id;
const folder = (id: string) => join(stateRoot, "build-checks", id);
const fileKinds = /\.(?:[cm]?[jt]sx?|kt|kts|java|gradle|properties|toml|xml|json|jsonc|ya?ml|html|css|scss|md|txt|csv|svg|webmanifest|png|jpg|jpeg|webp|gif|ico|woff2?|ttf|otf)$/i;
const workspaceSourceKinds = /\.(?:[cm]?[jt]sx?|css|scss|jsonc?|html|svg)$/i;
const binaryKinds = /\.(?:png|jpg|jpeg|webp|gif|ico|woff2?|ttf|otf)$/i;
const outputPaths: Partial<Record<Recipe, string[]>> = {
  "bridge-build": ["codex-bridge.mjs"],
  "web-build": ["web.zip"], "browser-tests": ["browser-report.xml", "browser-last-run.json", "browser-diagnostics.zip"],
  "android-debug-build": ["app-debug.apk", "android-app.json"], "android-unit-tests": ["android-report.xml"],
  "android-lint": ["android-lint.xml", "android-lint.html"], "android-instrumented-tests": ["android-report.xml"],
};
let stopping = false;
let pumping = false;
let scheduler: NodeJS.Timeout | undefined;
let capacitySample: { validUntil: number; cpus: number; memory: number } | undefined;
let capacityError: string | undefined;

function resources(spec: Spec) {
  const workers = spec.recipe === "browser-tests" ? spec.selection?.workers ?? 1 : 0;
  return { cpus: Math.max(2, workers), memory: workers > 2 ? 5 * gib : workers > 0 ? 3 * gib : 4 * gib };
}

async function dockerBudget(spec: Spec, projectId: string) {
  if (capacitySample && Date.now() < capacitySample.validUntil) return capacitySample;
  const project = await pickProject(projectId, []);
  const executor = await dockerExecutor(project, spec.recipe, true);
  if (!executor) { capacityError = "Docker executable is unavailable"; return null; }
  const result = await docker(executor, ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], 8000, 256);
  const values = /^(\d+)\s+(\d+)$/.exec(result.stdout.toString().trim());
  if (result.code !== 0 || !values || Number(values[2]) < 4 * gib) {
    capacityError = result.code !== 0 ? "Docker info failed"
      : !values ? "Docker resource response was invalid" : "Docker has less than four GiB";
    return null;
  }
  return capacitySample = { validUntil: Date.now() + 15_000, cpus: Number(values[1]),
    memory: Number(values[2]) - gib / 4 };
}

function row(id: string): Row {
  const value = database().prepare("SELECT * FROM check_runs WHERE id=?").get(id) as Row | undefined;
  if (!value) throw new BridgeError("Unknown check ID.");
  return value;
}

function alive(pid: number | null) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function activeCheckCount() {
  return database().prepare("SELECT pid FROM check_runs WHERE state='running'").all()
    .filter(({ pid }) => typeof pid === "number" && alive(pid)).length;
}

function checkFinishWrite({ id, state, pid }: Pick<Row, "id" | "state" | "pid">, status: State, result: object,
  stdout = "", stderr = "") {
  const finished = Date.now(), output = JSON.stringify(result);
  return () => {
    if (finishCheck(database(), id, { state, pid }, status, finished, output, stdout, stderr)) {
      operationChanged("check:" + id);
    }
  };
}

function finish(record: Pick<Row, "id" | "state" | "pid">, status: State, result: object, stdout = "", stderr = "") {
  checkFinishWrite(record, status, result, stdout, stderr)();
}

async function finishOwned(record: Pick<Row, "id" | "state" | "pid">, status: State, result: object, stdout = "", stderr = "") {
  try { await completionWrites.persist(record.id, checkFinishWrite(record, status, result, stdout, stderr)); }
  catch (error) {
    log("check_state_write_error", record.id);
    operationChanged("check:" + record.id);
    throw error;
  }
}

function visible(record: Row) {
  const spec: Spec = JSON.parse(record.spec);
  const lifecycle = record.result ? JSON.parse(record.result) : {};
  return { checkRunId: record.id, projectId: record.project, workspaceId: record.workspace, checkId: spec.checkId,
    ...(spec.nativeMode && { nativeMode: spec.nativeMode }),
    head: spec.head, revision: spec.revision, executionMode: spec.executionMode ?? "isolated", status: isQueued(record.state) ? "queued" : record.state, requestedAt: new Date(record.requested).toISOString(),
    startedAt: record.started ? new Date(record.started).toISOString() : null,
    finishedAt: record.finished ? new Date(record.finished).toISOString() : null,
    elapsedMs: record.started && record.finished ? record.finished - record.started : null,
    queuedMs: Math.max(0, (record.started ?? record.finished ?? Date.now()) - record.requested),
    timingsMs: lifecycle.timingsMs ?? {},
    cancellationRequested: Boolean(record.cancelled), backend: spec.backend ?? null,
    stage: isQueued(record.state) ? "waiting_for_executor" : lifecycle.stage ?? record.state,
    ...(record.state === "running" && completionWrites.has(record.id) && { completionPersistencePending: true }),
    progress: liveProgress(record.stdout ?? ""),
    ...(spec.recipe?.startsWith("android-") && { androidStage: androidStage(record.stdout ?? "") }) };
}

function androidStage(output: string) {
  return [...output.matchAll(/(?:^|\n)BRIDGE_ANDROID_STAGE (materializing|web_build|capacitor_sync|starting_emulator|gradle|collecting_android_results)(?=\n|$)/g)].at(-1)?.[1] ?? null;
}

function liveProgress(stdout: string) {
  const clean = stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  const report = [...clean.matchAll(/(?:^|\n)BRIDGE_TEST_PROGRESS \{"total":(\d{1,7}),"completed":(\d{1,7}),"pass":(\d{1,7}),"fail":(\d{1,7}),"skipped":(\d{1,7})\}/g)].at(-1);
  if (report) {
    const [total, completed, pass, fail, skipped] = report.slice(1).map(Number);
    if (completed <= total && completed === pass + fail + skipped) return { total, completed, pass, fail, skipped };
  }
  const counters = [...clean.matchAll(/(?:^|\n)\s*\[(\d+)\/(\d+)\]/g)].at(-1);
  if (!counters) return null;
  const total = Number(counters[2]);
  return { started: Number(counters[1]), total };
}

function docker(executor: DockerExecutor, args: string[], timeoutMs: number, capacity = logLimit, cancelled = () => false,
  live?: (out: Buffer, err: Buffer, truncated: boolean) => void) {
  return new Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; truncated: boolean; stopped?: "cancelled" | "timed_out" }>((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(systemroot|windir|comspec|temp|tmp|path|pathext|localappdata|programfiles)$/i.test(key)));
    const child = spawn(executor.executable,
      ["--config", executor.dockerConfig, "--host", "npipe:////./pipe/docker_engine", ...args],
      { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    const outputs: Buffer[][] = [[], []];
    const sizes = [0, 0];
    let truncated = false, stopped: "cancelled" | "timed_out" | undefined;
    let dirty = false;
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (!stopped && (cancelled() || Date.now() >= deadline)) {
        stopped = cancelled() ? "cancelled" : "timed_out";
        child.kill();
      }
      if (live && dirty) {
        dirty = false;
        live(Buffer.concat(outputs[0], sizes[0]), Buffer.concat(outputs[1], sizes[1]), truncated);
      }
    }, 150);
    const collect = (index: number, chunk: Buffer) => {
      dirty = true;
      const limit = (index === 1 ? logLimit : capacity) - sizes[index];
      if (chunk.length > limit) truncated = true;
      if (limit > 0) {
        const part = chunk.subarray(0, limit);
        sizes[index] += part.length;
        outputs[index].push(part);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => collect(0, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(1, chunk));
    child.once("error", () => {});
    child.once("close", (code) => {
      clearInterval(timer);
      resolve({ stdout: Buffer.concat(outputs[0], sizes[0]), stderr: Buffer.concat(outputs[1], sizes[1]), code, truncated, stopped });
    });
  });
}

async function dockerExecutor(project: Project, recipe?: Recipe, cleanupOnly = false): Promise<DockerExecutor | null> {
  const executable = (await configuration()).buildRunner?.dockerExecutable;
  const isAndroid = recipe?.startsWith("android-");
  const policy = isAndroid ? project.buildRunner?.androidDocker : undefined;
  const imageId = (isAndroid ? policy?.imageId : project.buildRunner?.imageId) ?? (cleanupOnly ? "" : undefined);
  if (!executable || imageId === undefined) return null;
  if (!cleanupOnly && recipe === "android-instrumented-tests" && !policy?.instrumented) return null;
  const stat = await lstat(executable).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || !samePath(await realpath(executable), executable)) return null;
  const dockerConfig = join(stateRoot, "build-checks", "docker-config");
  await mkdir(dockerConfig, { recursive: true, mode: 0o700 });
  await checkedRoot(dockerConfig);
  const android = policy && { mode: recipe === "android-debug-build" ? policy.debugMode : policy.testMode,
    layout: policy.layout, instrumented: recipe === "android-instrumented-tests" };
  return { kind: "docker", executable, dockerConfig, imageId, ...(android && { android }) };
}

async function executorFor(project: Project, recipe: Recipe, signal?: AbortSignal) {
  if (recipe.startsWith("android-") && project.buildRunner?.androidDocker) return dockerExecutor(project, recipe);
  const command = await commandExecutor(project, recipe, signal);
  if (recipe.startsWith("bridge-") || isCam05Recipe(recipe)) return command;
  return command ?? await dockerExecutor(project, recipe);
}

async function cleanupContainer(executor: DockerExecutor, id: string) {
  const removed = await docker(executor, ["rm", "--force", container(id)], 7000);
  if (removed.code === 0) return true;
  const listed = await docker(executor, ["ps", "--all", "--filter", "name=^/" + container(id) + "$", "--format", "{{.Names}}"], 5000, 4096);
  return listed.code === 0 && !listed.truncated && !listed.stdout.toString().trim();
}

function requireBuildPath(path: string, android = false) {
  const compiledAndroidSource = android && /^android\/app\/src\/(?:main|test)\/(?:java|kotlin)\/.+\.(?:kt|java)$/i.test(path);
  if ((!fileKinds.test(path) && !nativeProjectText(path) && !(android && path === "web/scripts/build-android.ps1")) || /(?:^|\/)(?:node_modules|dist|build|artifacts|private|personal|secrets?|credentials?|archives?|dumps?|training-data)(?:\/|$)/i.test(path)
    || (!compiledAndroidSource && /(?:^|\/)backups?(?:\/|$)/i.test(path))
    || /(?:local\.properties|(?:release|signing)[-.].*properties)$/i.test(path)
    || (android && /(?:^|\/)google-services\.json$/i.test(path))) throw new BridgeError("Build input is outside the input policy: " + path);
}

async function approvedInput(project: Project, path: string, android: boolean) {
  requireBuildPath(path, android);
  const limit = projectBudgets(project).buildFileBytes;
  const value = await readExactFile(project.root, path, limit).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!value) return null;
  if (binaryKinds.test(path)) validateFreedomMedia(project, path, value);
  else requireSafeText(decodeBuildText(value, path), path, limit, project);
  return value;
}

function decodeBuildText(value: Buffer, path: string) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value); }
  catch { throw new ContentPolicyError({ code: "invalid_utf8", rule: "strict_utf8_decode", path }); }
}

function nativePolicy<T>(action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith("CAM05_")) throw new BridgeError(error.message);
    throw error;
  }
}

async function capture(project: Project, workspaceId: string | null, spec: Spec, allowClosed = false) {
  const { revision, recipe } = spec;
  if (!project.buildRunner) throw new BridgeError("Build input policy was revoked.");
  const budget = projectBudgets(project);
  if (isCam05Recipe(recipe)) {
    const pin = project.buildRunner.cam05?.[recipe];
    if (!pin) throw new BridgeError("CAM05_POLICY_CHANGED: native registration was revoked.");
    const mode = nativePolicy(() => cam05Mode(pin, spec.checkId, spec.head, workspaceId !== null, revision,
      spec.executionMode === "direct", spec.nativeMode ?? "reviewed"));
    const dev = mode === "development" ? pin.development : undefined;
    const paths = [...(dev?.files ?? Object.keys(pin.sourceFiles))].sort();
    enforceBudget(paths.length, budget.buildFiles, "build_input_files");
    let overlay: ReturnType<typeof cam05Overlay> | undefined;
    if (workspaceId !== null) {
      const workspace = await checkWorkspace(workspaceId, allowClosed);
      if (!dev || !workspaceWriteEnabled(project) || workspace.project.id !== project.id ||
          !samePath(workspace.project.root, project.root) || workspace.resources.length)
        throw new BridgeError("CAM05_SCOPE_DENIED: expected a permitted text-only workspace for this project.");
      overlay = nativePolicy(() => cam05Overlay(paths, revision, {
        revision: workspace.revision, base: new Map(workspace.base), data: new Map(workspace.data),
      }, path => allowsFile(project, path, true) && allowsEngineeringFile(project, path, true)));
    }
    const files = new Map<string, Buffer>();
    let bytes = 0;
    for (const path of paths) {
      const edit = overlay?.get(path);
      const original = await approvedInput(project, path, false);
      if (edit && (original?.toString("utf8") ?? null) !== edit.base)
        throw new BridgeError("CAM05_SOURCE_CHANGED: workspace base differs from checkout at " + path);
      if (edit && !original && (!project.directEngineering?.allowCreate || await readWorkspaceSource(project, path) !== null))
        throw new BridgeError("CAM05_SCOPE_DENIED: workspace creation is unavailable at " + path);
      if (edit) requireSafeText(edit.text, path, budget.buildFileBytes, project);
      const data = edit ? Buffer.from(edit.text) : original;
      if (!data) throw new BridgeError("CAM05_SOURCE_CHANGED: missing registered input " + path);
      enforceBudget(data.length, budget.buildFileBytes, "build_file_bytes", path);
      enforceBudget(bytes += data.length, budget.buildBytes, "build_input_bytes");
      files.set(path, data);
    }
    const checksum = dev ? cam05DevelopmentHash(dev.files, files)
      : cam05SourceHash(pin.sourceFiles, files);
    if (!checksum) {
      const changed = paths.find(path => digest(files.get(path)!) !== pin.sourceFiles[path]);
      throw new BridgeError(dev ? "CAM05_SCOPE_DENIED: development snapshot differs from its registered file set."
        : "CAM05_SOURCE_CHANGED: reviewed bytes differ at " + changed + ". Use an owner-registered development check or review the new manifest.");
    }
    return { files, checksum, observation: checksum, excludedWorkspaceChanges: [] as string[] };
  }
  const androidDocker = recipe?.startsWith("android-") ? project.buildRunner.androidDocker : undefined;
  const android = recipe?.startsWith("android-") ? androidDocker ?? project.buildRunner.android : undefined;
  const capacitor = androidDocker ? (recipe === "android-debug-build" ? androidDocker.debugMode : androidDocker.testMode) === "capacitor"
    : recipe === "android-debug-build" && project.buildRunner.android?.mode === "capacitor";
  const androidRoots = (capacitor ? android?.capacitorSourceRoots : android?.sourceRoots) ?? [];
  const paths = new Set([...project.buildRunner.inputs, ...((capacitor ? android?.capacitorInputs : android?.inputs) ?? [])]);
  for (const path of paths) if (isArchivedPath(project, path)) paths.delete(path);
  const packageRoots = project.freedomMode ? [...paths].flatMap(path => path.endsWith("/package.json") ? [path.slice(0, -"/package.json".length)] : []) : [];
  const rootPackage = !!project.freedomMode && paths.has("package.json");
  const dynamicRoots = [...new Set([...project.buildRunner.workspaceSourceRoots, ...androidRoots, ...packageRoots])];
  const withinDynamicRoots = (path: string) => rootPackage || dynamicRoots.some(root => path.startsWith(root + "/"));
  const withinAndroidRoots = (path: string) => androidRoots.some(root => path.startsWith(root + "/"));
  const sourceKind = (path: string) => workspaceSourceKinds.test(path) || nativeProjectText(path) ||
    (withinAndroidRoots(path) && fileKinds.test(path)) ||
    (!!project.freedomMode && (binaryKinds.test(path) || /\.(?:toml|xml|ya?ml|webmanifest)$/i.test(path)));
  if ((project.trustedDeveloper || project.freedomMode) && (rootPackage || dynamicRoots.length)) {
    const { stdout } = await gitCommand(project, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...(rootPackage ? [] : dynamicRoots)]);
    for (const path of stdout.split("\0")) {
      if (!path || !withinDynamicRoots(path) || !sourceKind(path) || isArchivedPath(project, path)) continue;
      try { safePath(path); } catch { continue; }
      if (!allowsFile(project, path) && !withinAndroidRoots(path) && !freedomMediaPath(project, path)) continue;
      try { requireBuildPath(path, Boolean(android)); } catch (error) { if (project.freedomMode && error instanceof BridgeError) continue; throw error; }
      paths.add(path);
    }
  }
  const pathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const pathKeys = new Set([...paths].map(pathKey));
  if (pathKeys.size !== paths.size) throw new BridgeError("Dynamic build input paths collide by case.");
  const workspaceOnly = new Set<string>();
  const excludedWorkspaceChanges: string[] = [];
  const overlay = new Map<string, { text: string | null; base: string | null }>();
  const resourceOverlay = new Map<string, {before: BlobRef | null; after: BlobRef | null}>();
  if (workspaceId) {
    const workspace = await checkWorkspace(workspaceId, allowClosed);
    if (workspace.revision !== revision) throw new BridgeError("Workspace revision changed.");
    if (workspace.project.id !== project.id || !samePath(workspace.project.root, project.root)) throw new BridgeError("Workspace belongs to a different build project.");
    const base = new Map(workspace.base);
    for (const [path, text] of workspace.data) {
      const original = base.get(path) ?? null;
      if (!paths.has(path)) {
        if (original === text) continue;
        if (project.freedomMode && !pathKeys.has(pathKey(path)) && (!withinDynamicRoots(path) || !sourceKind(path))) {
          excludedWorkspaceChanges.push(path);
          continue;
        }
        if (original !== null || text === null || pathKeys.has(pathKey(path)) ||
            !project.directEngineering?.allowCreate || !allowsFile(project, path, true) ||
            !withinDynamicRoots(path) ||
            !sourceKind(path)) {
          throw new BridgeError("Workspace change is outside the registered build input manifest: " + path);
        }
        requireBuildPath(path, Boolean(android));
        paths.add(path);
        pathKeys.add(pathKey(path));
        workspaceOnly.add(path);
      }
      overlay.set(path, { text, base: original });
    }
    for (const resource of workspace.resources) {
      const {path, before, after} = resource;
      if (!paths.has(path)) {
        if (pathKeys.has(pathKey(path))) throw new BridgeError("Workspace resource paths collide by case: " + path);
        if (!withinDynamicRoots(path) || !binaryKinds.test(path)) {
          excludedWorkspaceChanges.push(path);
          continue;
        }
        requireBuildPath(path, Boolean(android));
        if (before) throw new BridgeError("Workspace resource is missing from the registered build inputs: " + path);
        paths.add(path);
        pathKeys.add(pathKey(path));
      }
      if (!binaryKinds.test(path)) throw new BridgeError("Workspace resource is outside the registered build input policy: " + path);
      enforceBudget(after?.bytes ?? 0, budget.buildFileBytes, "build_file_bytes", path);
      resourceOverlay.set(path, resource);
    }
  }
  enforceBudget(paths.size, budget.buildFiles, "build_input_files");
  let bytes = 0;
  const files = new Map<string, Buffer>();
  const entries: [string, string | null, string | null][] = [];
  const captureFile = async (path: string) => {
    let original = null;
    if (workspaceOnly.has(path)) {
      // Check the missing source path with the same link checks as workspace creation.
      const current = await readWorkspaceSource(project, path).catch(() => {
        throw new BridgeError("Workspace-only build input cannot be validated in the project: " + path);
      });
      if (current !== null) throw new BridgeError("Workspace-only build input already exists in the project: " + path);
    } else {
      original = await approvedInput(project, path, Boolean(android));
    }
    const override = overlay.get(path);
    const resource = resourceOverlay.get(path);
    if (resource) {
      if ((original && digest(original)) !== (resource.before?.sha256 ?? null))
        throw new BridgeError("A project resource changed since the workspace snapshot: " + path);
      return { path, data: resource.after && await readCheckpointBlob(resource.after), original };
    }
    if (override && (original?.toString("utf8") ?? null) !== override.base) throw new BridgeError("A project file changed since the workspace snapshot: " + path);
    const data = override === undefined || override.text === override.base ? original : override.text === null ? null : Buffer.from(override.text);
    if (override && override.text !== null && override.text !== override.base) requireSafeText(override.text, path, budget.buildFileBytes, project);
    return { path, data, original };
  };
  const sortedPaths = [...paths].sort();
  for (let offset = 0; offset < sortedPaths.length; offset += 12) {
    const settled = await Promise.allSettled(sortedPaths.slice(offset, offset + 12).map(captureFile));
    for (const item of settled) {
      if (item.status === "rejected") throw item.reason;
      const { path, data, original } = item.value;
      if (data) {
        bytes += data.length;
        enforceBudget(bytes, budget.buildBytes, "build_input_bytes");
        files.set(path, data);
      }
      const checksum = data && digest(data);
      entries.push([path, checksum, data === original ? checksum : original && digest(original)]);
    }
  }
  return { files, excludedWorkspaceChanges, checksum: digest(JSON.stringify(entries.map(([path, sha]) => [path, sha]))), observation: digest(JSON.stringify(entries)) };
}

export async function workspaceCheckEvidence(workspaceId: string, revision: number) {
  const { project } = await checkWorkspace(workspaceId, true);
  const head = await gitTarget(project).catch(() => null);
  if (!head) return [];
  const candidates = database().prepare(`SELECT * FROM check_runs WHERE workspace=? AND project=? AND root=? AND state='completed'
    AND json_extract(spec,'$.revision')=? AND json_extract(spec,'$.head')=? AND json_extract(result,'$.exitCode')=0
    AND json_extract(result,'$.sourceChanged')=0 ORDER BY finished DESC LIMIT 50`)
    .all(workspaceId, project.id, project.root, revision, head.head) as Row[];
  const captured = new Map<Recipe, string | undefined>();
  const executors = new Map<Recipe, string | undefined>();
  const evidence = [];
  for (const candidate of candidates) {
    const spec: Spec = JSON.parse(candidate.spec);
    if (!spec.recipe || spec.preview || !project.directEngineering?.localChecks.find(check => check.id === spec.checkId && check.recipe === spec.recipe)) continue;
    if (!executors.has(spec.recipe)) {
      const executor = await executorFor(project, spec.recipe).catch(() => null);
      executors.set(spec.recipe, executor ? digest(JSON.stringify(executor)) : undefined);
    }
    if (!spec.executorHash || executors.get(spec.recipe) !== spec.executorHash) continue;
    if (!captured.has(spec.recipe)) {
      captured.set(spec.recipe, (await capture(project, workspaceId, spec, true).catch(() => null))?.checksum);
    }
    const result = JSON.parse(candidate.result ?? "{}");
    if (!captured.get(spec.recipe) || captured.get(spec.recipe) !== result.checkedSourceHash || result.cleanupPending) continue;
    evidence.push({ checkRunId: candidate.id, checkId: spec.checkId, recipe: spec.recipe, selection: spec.selection ?? null,
      ...(spec.nativeMode && { nativeMode: spec.nativeMode }),
      revision, head: head.head, checkedSourceHash: result.checkedSourceHash, backend: spec.backend });
  }
  return (await gitTarget(project).catch(() => null))?.head === head.head ? evidence : [];
}

function safeLog(data: Buffer, truncated: boolean) {
  const text = data.toString("utf8").replace(/\r\n?/g, "\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  return redact(truncated && !text.endsWith("\n") ? text.slice(0, Math.max(0, text.lastIndexOf("\n"))) : text);
}

function extractArtifact(tar: Buffer, name: string) {
  // Docker stdout is a tar stream. Read one regular file as data and never extract paths or links.
  if (tar.length < 1024 || !["\0", "0"].includes(tar.toString("ascii", 156, 157))) return null;
  if (tar.toString("utf8", 0, 100).split("\0")[0] !== name || tar.subarray(345, 500).some(Boolean)) return null;
  const header = tar.toString("ascii", 124, 136).replace(/\0/g, "").trim();
  if (!/^[0-7]+$/.test(header)) return null;
  const size = Number.parseInt(header, 8);
  if (!Number.isSafeInteger(size) || size > artifactLimit || 512 + size > tar.length ||
      tar.subarray(512 + Math.ceil(size / 512) * 512).some(Boolean)) return null;
  return tar.subarray(512, 512 + size);
}

async function collectArtifacts(executor: DockerExecutor, id: string, spec: Spec, sourceHash: string, success: boolean, cancelled: () => boolean) {
  const artifacts: Artifact[] = [];
  const failed: string[] = [];
  const directory = join(folder(id), "artifacts");
  await mkdir(directory, { mode: 0o700 });
  const previews = spec.preview && Array.from({ length: spec.preview.screenshots }, (_, index) => "preview-" + (index + 1) + ".png");
  const names = previews ? ["preview-report.json", ...previews] : outputPaths[spec.recipe!] ?? [];
  for (const name of names) {
    const copied = await docker(executor, ["cp", container(id) + ":/work/result/" + name, "-"], 25_000, artifactLimit + 16384, cancelled);
    const data = copied.code === 0 && !copied.truncated && !copied.stopped ? extractArtifact(copied.stdout, name) : null;
    if (!data || (name === "app-debug.apk" && data.subarray(0, 4).toString("hex") !== "504b0304")) {
      if (name !== "browser-diagnostics.zip" || !success) failed.push(name);
      continue;
    }
    await writeFile(join(directory, name), data, { flag: "wx", mode: 0o600 });
    artifacts.push({ name, bytes: data.length, checksum: digest(data), createdAt: new Date().toISOString(), sourceHash, head: spec.head });
  }
  return { artifacts, missingArtifacts: failed };
}

async function collectCommandArtifact(id: string, source: string, spec: Spec, sourceHash: string, executor: NativeExecutor) {
  if (isCam05Recipe(spec.recipe)) {
    const name = cam05Output[spec.recipe];
    const data = await readExactFile(source, cam05ResultPath + "/" + name,
      spec.recipe === "cam05-windows-x64" ? 8 * 1024 * 1024 : artifactLimit).catch(() => null);
    if (!data?.length) throw new BridgeError("CAM05_OUTPUT_INVALID: expected a bounded regular CAM-05 artifact.");
    const report = spec.recipe === "cam05-windows-x64" ? junitReport(data.toString("utf8")) : null;
    const kit = executor.cam05;
    const abi = spec.recipe === "cam05-android-arm64" && kit && "exports" in kit ? cam05AndroidAbi(data, kit.exports) : null;
    if (spec.recipe === "cam05-windows-x64"
      ? report?.testCounts.tests !== 2 || report.testCounts.pass !== 2 || report.failedTests.length ||
        [...data.toString("utf8").matchAll(/<testcase\b/g)].length !== 2 || /<skipped\b/i.test(data.toString("utf8"))
      : !abi) {
      throw new BridgeError("CAM05_OUTPUT_INVALID: expected two passing CTest cases or the pinned Android ABI.");
    }
    const directory = join(folder(id), "artifacts");
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, name), data, { flag: "wx", mode: 0o600 });
    return { artifacts: [{ name, bytes: data.length, checksum: digest(data), createdAt: new Date().toISOString(), sourceHash, head: spec.head }],
      missingArtifacts: [], ...(report ?? {}), ...(abi && { androidAbi: abi }) };
  }
  const name = spec.recipe === "android-unit-tests" ? "android-test-report.zip" : spec.recipe && outputPaths[spec.recipe]?.[0];
  if (!name) return { artifacts: [], missingArtifacts: [] };
  const path = name === "web.zip" ? join(source, "web", "bridge-web.zip") : join(source, "bridge-runtime", "result", name);
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > artifactLimit || !samePath(await realpath(path), path)) {
    return { artifacts: [], missingArtifacts: [name] };
  }
  const data = await readFile(path);
  const expectedFormat = name === "codex-bridge.mjs" ? data.subarray(0,256).toString("utf8").includes("createRequire")
    : data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]));
  if (data.length !== stat.size || !expectedFormat) {
    return { artifacts: [], missingArtifacts: [name] };
  }
  const directory = join(folder(id), "artifacts");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, name), data, { flag: "wx", mode: 0o600 });
  return { artifacts: [{ name, bytes: data.length, checksum: digest(data), createdAt: new Date().toISOString(), sourceHash, head: spec.head }], missingArtifacts: [] };
}

function diag(stdout: string, stderr: string) {
  const diagnosticErrors = (stderr + "\n" + stdout).split("\n").filter((line) => /(?:error TS\d+:|error:|^not ok |FAILURE:)/i.test(line))
    .slice(0, 30).map((line) => line.slice(0, 400));
  const tests = Object.fromEntries(["tests", "pass", "fail", "skipped"].flatMap((name) => {
    const found = new RegExp("^# " + name + " (\\d+)$", "m").exec(stdout);
    return found ? [[name, Number(found[1])]] : [];
  }));
  return { diagnosticErrors, testCounts: Object.keys(tests).length ? tests : null };
}

function androidCompilerErrors(output: string) {
  return [...output.matchAll(/^(?:([ew]):[^\S\n]*)?(?:file:\/\/)?\/work\/project\/([^\n:]{1,240}):(\d{1,8})(?::(\d{1,8}))?[^\S\n]*:?([^\n]*)$/gm)]
    .filter((match) => match[1] === "e" || /^\s*(?:error|fatal error):/i.test(match[5]))
    .slice(0, 40).map((match) => ({ file: match[2], line: Number(match[3]), column: match[4] ? Number(match[4]) : null,
      message: match[5].trim().slice(0, 500) }));
}

async function androidTestResults(source: string) {
  const directory = join(source, "android", "app", "build", "test-results", "testDebugUnitTest");
  if (!await checkedRoot(directory).catch(() => null)) return {};
  const names = (await readdir(directory)).filter(name => /^TEST-.+\.xml$/i.test(name)).sort();
  const testCounts = { tests: 0, pass: 0, fail: 0, errors: 0, skipped: 0 };
  const failedTests: NonNullable<ReturnType<typeof junitReport>>["failedTests"] = [];
  let bytes = 0, partial = names.length > 2000, reports = 0;
  for (const name of names.slice(0, 2000)) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || !samePath(await realpath(path), path)) { partial = true; continue; }
    if ((bytes += stat.size) > 8 * 1024 * 1024) { partial = true; break; }
    const report = junitReport(await readFile(path, "utf8"));
    if (!report) { partial = true; continue; }
    reports++;
    for (const key of Object.keys(testCounts) as (keyof typeof testCounts)[]) testCounts[key] += report.testCounts[key];
    failedTests.push(...report.failedTests.slice(0, 100 - failedTests.length));
  }
  return reports ? { testCounts, failedTests, partialTestReport: partial, failedTestsTruncated: testCounts.fail + testCounts.errors > failedTests.length } : {};
}

type TaskSource = { contents: Awaited<ReturnType<typeof captureTaskCheck>>; observe: (project: Project) => ReturnType<typeof captureTaskCheck>;
  signal: AbortSignal; registrationHash: string };

async function execute(id: string, initial: Project, executor: Executor, timeoutSeconds: number | null, preview: BrowserPreview | undefined, taskSource?: TaskSource) {
  const record = row(id), spec: Spec = JSON.parse(record.spec);
  if (record.state !== "running" || record.pid !== process.pid) return;
  const cancelled = () => stopping || !!taskSource?.signal.aborted || Boolean(row(id).cancelled);
  const native = isCam05Recipe(spec.recipe);
  let sourceSnapshot: string | undefined;
  let commandHome: string | undefined;
  let nativeArtifacts: Artifact[] | undefined;
  let previewRequest: string | undefined;
  let browserRequest: string | undefined;
  let androidRequest: string | undefined;
  let dependencyRequest: string | undefined;
  let owned = false, status: State = "unavailable";
  let result: Record<string, unknown> = { backend: executor.kind,
    ...(taskSource && { registrationHash: taskSource.registrationHash }),
    ...(spec.recipe === "bridge-tests" && { testCoverage: "windows_fixture_suite" }),
    ...(spec.recipe === "bridge-tests-core" && { testCoverage: "git_independent_core" }) };
  let stdout = "", stderr = "";
  const timingsMs: Record<string, number> = {};
  let phaseStarted = performance.now(), phase: string | undefined;
  const endPhase = () => {
    if (phase) timingsMs[phase] = (timingsMs[phase] ?? 0) + Math.round(performance.now() - phaseStarted);
  };
  const stage = (value: string) => {
    endPhase();
    phase = value;
    phaseStarted = performance.now();
    result.timingsMs = timingsMs;
    result.stage = value;
    database().prepare("UPDATE check_runs SET result=? WHERE id=? AND state='running' AND pid=?")
      .run(JSON.stringify(result), id, record.pid);
    operationChanged("check:" + id);
  };
  const output = (out: Buffer, err: Buffer, truncated: boolean) => {
    const liveOut = safeLog(out, true), liveErr = safeLog(err, true);
    try {
      database().prepare("UPDATE check_runs SET stdout=?,stderr=?,result=? WHERE id=? AND state='running' AND pid=?")
        .run(liveOut, liveErr, JSON.stringify({ ...result, truncated }), id, record.pid);
    } catch { /* The next flush or terminal update persists the buffered output. */ }
  };
  try {
    stage("validating");
    const registered = await pickProject(record.project, [], true);
    if (!samePath(initial.root, registered.root) || JSON.stringify(initial.buildRunner) !== JSON.stringify(registered.buildRunner)) {
      throw new BridgeError("Build runner policy changed.");
    }
    if (cancelled()) { status = "cancelled"; return; }
    if (executor.kind === "docker") {
      // Desktop can be starting at sign-in or waking its VM. Retry only this read-only probe.
      stage("waiting_for_docker");
      for (let attempt = 0; ; attempt++) {
        const backend = await docker(executor, ["info", "--format", "{{.OSType}}"], 7000, 4096, cancelled);
        if (cancelled()) { status = "cancelled"; return; }
        if (backend.code === 0) {
          if (backend.stdout.toString().trim() === "linux") break;
          result.errorCode = "DOCKER_ENGINE_NOT_LINUX";
          throw new BridgeError("Docker Desktop must be using the Linux container engine.");
        }
        if (attempt === 4) {
          result.errorCode = "DOCKER_ENGINE_UNAVAILABLE";
          throw new BridgeError("The Docker Linux engine did not become ready. Check Docker Desktop and its WSL backend.");
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      const image = await docker(executor, ["image", "inspect", "--format", "{{.Id}}", executor.imageId], 5000, 4096, cancelled);
      if (image.code !== 0 || image.stdout.toString().trim() !== executor.imageId) throw new BridgeError("The registered local build image is unavailable.");
    }
    if (Boolean(spec.taskId) !== Boolean(taskSource)) throw new BridgeError("Task check snapshot is unavailable.");
    if (!taskSource && (await gitTarget(registered)).head !== spec.head) throw new BridgeError("Source HEAD changed before capture.");
    if (native && (executor.kind !== "app-server" || !executor.cam05 || spec.executionMode === "direct" || taskSource))
      throw new BridgeError("CAM05_ISOLATION_REQUIRED: native checks require the registered isolated App Server.");
    stage("capturing");
    const contents = taskSource?.contents ?? await capture(registered, record.workspace, spec);
    if (native) {
      result.nativeMode = spec.nativeMode ?? "reviewed";
      result.registrationHash = spec.executorHash;
      result.fingerprintScope = spec.nativeMode === "development" ? "owner_scoped_cam05_objects" : "owner_reviewed_cam05_files";
      if (spec.nativeMode === "development" && spec.nativeSourceHash !== contents.checksum)
        throw new BridgeError("CAM05_SOURCE_CHANGED: development inputs changed after queueing.");
    }
    if (spec.profileSourceHash && spec.profileSourceHash !== contents.checksum) {
      throw new BridgeError("Check profile inputs changed after it was queued.");
    }
    result.checkedSourceHash = contents.checksum;
    if (contents.excludedWorkspaceChanges.length) {
      result.excludedWorkspaceChangeCount = contents.excludedWorkspaceChanges.length;
      result.excludedWorkspaceChanges = contents.excludedWorkspaceChanges.slice(0, 50);
    }
    if (cancelled()) { status = "cancelled"; return; }
    const runs = join(stateRoot, "build-checks");
    await mkdir(runs, { recursive: true, mode: 0o700 });
    await checkedRoot(runs);
    await mkdir(folder(id), { mode: 0o700 });
    const direct = spec.executionMode === "direct";
    const source = direct ? registered.root : join(folder(id), "source");
    const liveGrants = direct ? await directGrants(registered, [], "ask") : undefined;
    if (!direct) {
      sourceSnapshot = source;
      stage("copying_snapshot");
      await writeFiles(source, contents.files);
    }
    if (/[,\r\n]/.test(source)) throw new BridgeError("Invalid snapshot mount path.");
    let dockerImage = executor.kind === "docker" ? executor.imageId : undefined;
    let provisioned: string | undefined;
    const bridgeCheck = executor.kind === "app-server" && executor.bridge;
    const capturedLock = contents.files.get(bridgeCheck ? "pnpm-lock.yaml" : "web/package-lock.json");
    if (!direct && !bridgeCheck && registered.buildRunner?.dependencyCache && (executor.kind === "app-server" ? executor.web : !executor.android || executor.android.mode === "capacitor")) {
      stage("provisioning_dependencies");
      for (const path of [".npmrc", "web/.npmrc"]) {
        const exists = await lstat(join(registered.root, path)).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (exists) throw new BridgeError("NPM_PROJECT_CONFIG_UNSUPPORTED: project .npmrc is outside the fixed dependency installation policy.");
      }
      const plan = npmDependencyPlan(contents.files.get("web/package.json"), capturedLock);
      if (executor.kind === "app-server" && executor.web) {
        const prepared = await provisionWindowsDependencies(registered, plan, executor.web, cancelled);
        provisioned = prepared.dependencies;
        result.dependencyFingerprint = prepared.key;
        result.dependencyCache = prepared.source;
      } else if (executor.kind === "docker") {
        const prepared = await provisionDockerDependencies(registered, plan, executor.imageId,
          (args, deadline, capacity) => docker(executor, args, deadline, capacity, cancelled), cancelled);
        dockerImage = prepared.image;
        result.dependencyFingerprint = prepared.key;
        result.dependencyCache = prepared.source;
        // The image was verified against the package graph. Retain the recipe's exact snapshot-lock handshake.
        dependencyRequest = join(folder(id), "npm-lock.sha256");
        await writeFile(dependencyRequest, plan.rawLock, { flag: "wx", mode: 0o600 });
      }
    }
    if (!direct && executor.kind === "app-server") {
      stage("preparing_dependencies");
      await prepareCommandCheck(executor, source, capturedLock, cancelled, provisioned);
    }
    const current = await pickProject(record.project, [], true);
    const runtime = spec.recipe && await executorFor(current, spec.recipe, taskSource?.signal);
    const check = current.directEngineering?.localChecks.find((item) => item.id === spec.checkId);
    if ((taskSource && (!runtime || taskCheckHash(current, spec.checkId, runtime) !== taskSource.registrationHash ||
        !taskCheckPolicy(current, spec.checkId, [...contents.files.keys()]))) ||
      !runtime || JSON.stringify(runtime) !== JSON.stringify(executor) || !current.allowTasks || check?.recipe !== spec.recipe ||
      !samePath(current.root, registered.root) || JSON.stringify(current.buildRunner) !== JSON.stringify(registered.buildRunner)) {
      throw new BridgeError("Build execution policy was revoked or changed.");
    }
    if (cancelled()) { status = "cancelled"; return; }
    if (taskSource && (await taskSource.observe(current).catch(() => null))?.checksum !== contents.checksum) {
      result.sourceChanged = true;
      throw new BridgeError("Task snapshot changed or became unavailable before execution.");
    }
    if (!direct && sdkInputsForCheck(current, spec.checkId).length) stage("verifying_sdk_inputs");
    const sdk = direct ? [] : await checkedSdkInputs(current, spec.checkId, AbortSignal.timeout(60_000));
    if (sdk.length) result.sdkInputs = sdk.map(({ id, sha256, bytes }) => ({ id, sha256, bytes }));
    if (isCam05Recipe(spec.recipe)) {
      const pin = executor.kind === "app-server" && executor.cam05;
      if (!pin || sdk.length !== 1 || sdk[0].id !== cam05Sdk[spec.recipe] || sdk[0].sha256 !== pin.archiveSha256)
        throw new BridgeError("CAM05_SDK_CHANGED: the verified archive differs from the prepared OpenCV registration.");
      result.nativeInputs = { toolchainSha256: pin.toolchain.sha256, openCvTreeSha256: pin.openCv.sha256, cmakeVersion: pin.cmakeVersion,
        ...("ndkVersion" in pin ? { ndkVersion: pin.ndkVersion } : { windowsSdkVersion: pin.windowsSdkVersion }) };
    }
    if (cancelled()) { status = "cancelled"; return; }
    // Kit verification can take minutes. Reauthorize after it and verify the actual staged bytes.
    const validateNative = async () => {
      const latest = await pickProject(record.project, [], true);
      if (JSON.stringify(latest) !== JSON.stringify(registered) || !spec.recipe ||
          JSON.stringify(await executorFor(latest, spec.recipe)) !== JSON.stringify(executor))
        throw new BridgeError("CAM05_POLICY_CHANGED: owner registration changed during the check.");
      if ((await capture(latest, record.workspace, spec)).checksum !== contents.checksum ||
          (await gitTarget(latest)).head !== spec.head)
        throw new BridgeError("CAM05_SOURCE_CHANGED: HEAD or registered inputs changed during the check.");
      for (const [path, data] of contents.files) {
        const copy = await readExactFile(source, path, data.length);
        if (!copy.equals(data)) throw new BridgeError("CAM05_SOURCE_CHANGED: snapshot changed at " + path);
      }
    };
    let run;
    if (executor.kind === "app-server") {
      if (!native) result.workerClosed = false;
      const recipe = commandRecipes.find(candidate => candidate === spec.recipe);
      if (!recipe) throw new BridgeError("Unsupported offline check.");
      stage("starting_executor");
      const home = join(folder(id), "command-home");
      if (native) commandHome = home;
      run = await runCommandCheck(executor, recipe, source, home, timeoutSeconds === null ? Infinity : timeoutSeconds * 1000, logLimit,
        cancelled, output, () => stage("executing"), liveGrants && {grants:liveGrants,inputs:[...contents.files.keys()]}, !!taskSource,
        native ? [] : sdk, native ? () => { result.workerClosed = false; stage("launching_executor"); } : undefined,
        native ? { checkId: spec.checkId, development: spec.nativeMode === "development", validate: validateNative } : undefined);
      result.workerClosed = run.closed;
      if (!run.closed || run.failure) {
        stdout = safeLog(run.stdout, run.truncated);
        stderr = safeLog(run.stderr, run.truncated);
        throw new BridgeError(run.failure ?? "The check executor did not confirm shutdown.");
      }
    } else {
      let requestMount: string[] = [];
      let invocation = ["-File", "/opt/bridge/Invoke-BridgeCheck.ps1", "-Recipe", spec.recipe!];
      let entrypoint = "/usr/bin/pwsh";
      if (executor.android) {
        androidRequest = join(folder(id), "android.json");
        await writeFile(androidRequest, JSON.stringify(executor.android), { flag: "wx", mode: 0o600 });
        requestMount = ["--mount", "type=bind,source=" + androidRequest + ",target=/bridge-android.json,readonly"];
        entrypoint = "/usr/local/bin/node";
        invocation = ["/opt/bridge/run-android-check.mjs", spec.recipe!];
      }
      if (preview) {
        previewRequest = join(folder(id), "preview.json");
        await writeFile(previewRequest, JSON.stringify(preview), { flag: "wx", mode: 0o600 });
        requestMount = ["--mount", "type=bind,source=" + previewRequest + ",target=/bridge-preview.json,readonly"];
      }
      if (spec.recipe === "browser-tests") {
        const selection = browserSelection.parse(spec.selection ?? {});
        const file = selection.file?.slice(4);
        if (selection.file && !contents.files.has(selection.file)) throw new BridgeError("Selected browser test is absent from the source snapshot.");
        const lastRun = selection.failedFromCheckRunId
          ? await previousBrowserResult(record.project, selection.failedFromCheckRunId) : undefined;
        browserRequest = join(folder(id), "browser.json");
        await writeFile(browserRequest, JSON.stringify({ file, name: selection.name, repeat: selection.repeat ?? 1, workers: selection.workers ?? 1, lastRun }),
          { flag: "wx", mode: 0o600 });
        requestMount.push("--mount", "type=bind,source=" + browserRequest + ",target=/bridge-browser.json,readonly");
        invocation = ["-Command", browserRecipe];
      }
      if (dependencyRequest) requestMount.push("--mount", "type=bind,source=" + dependencyRequest + ",target=/opt/bridge/web-package-lock.sha256,readonly");
      for (const { id, path, name, variable } of sdk) {
        const target = "/bridge-sdk/" + id + "/" + name;
        requestMount.push("--mount", "type=bind,source=" + path + ",target=" + target + ",readonly", "--env", variable + "=" + target);
      }
      // Cleanup by generated name even if cancellation raced with container creation.
      stage("starting_executor");
      owned = true;
      const { memory, cpus } = resources(spec);
      const created = await docker(executor, ["create", "--name", container(id), "--pull", "never", "--network", "none",
        "--user", "10001:10001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--memory", String(memory), "--cpus", String(cpus),
        ...(spec.recipe === "browser-tests" || executor.android ? ["--init", "--pids-limit", spec.selection?.workers && spec.selection.workers > 2 ? "768" : "512"] : ["--pids-limit", "192"]),
        ...(spec.recipe === "browser-tests" ? ["--shm-size", "768m"] : []),
        "--mount", "type=bind,source=" + source + ",target=/input,readonly",
        ...requestMount, "--workdir", "/work", "--entrypoint", entrypoint, dockerImage!,
        ...(executor.android ? [] : ["-NoLogo", "-NoProfile", "-NonInteractive"]), ...invocation],
        40_000, 4096, cancelled);
      if (created.code !== 0) {
        const detail = created.stderr.toString("utf8");
        const errorCode = created.stopped === "timed_out" ? "DOCKER_CREATE_TIMEOUT"
          : /no such image|unable to find image/i.test(detail) ? "DOCKER_IMAGE_MISSING"
          : /mount|bind source/i.test(detail) ? "DOCKER_SNAPSHOT_MOUNT_FAILED"
          : /cannot connect|error during connect|connection refused|deadline exceeded/i.test(detail) ? "DOCKER_ENGINE_UNAVAILABLE"
          : /no space left/i.test(detail) ? "DOCKER_STORAGE_FULL"
          : /already in use|conflict/i.test(detail) ? "DOCKER_CONTAINER_NAME_CONFLICT"
          : "DOCKER_CREATE_FAILED";
        result.errorCode = errorCode;
        throw new BridgeError("Docker refused the isolated build container (" + errorCode + ").");
      }
      stage("executing");
      run = await docker(executor, ["start", "--attach", container(id)], timeoutSeconds === null ? Infinity : timeoutSeconds * 1000, logLimit, cancelled, output);
      if (!run.stopped && (run.code === null || run.code >= 125)) {
        const inspected = await docker(executor, ["inspect", "--format", "{{.State.OOMKilled}} {{.State.ExitCode}}", container(id)], 3000, 256);
        const state = /^(true|false) (\d+)$/.exec(inspected.stdout.toString().trim());
        if (state?.[1] === "true") result.errorCode = "DOCKER_OUT_OF_MEMORY";
        else if (run.code === 139) result.errorCode = "DOCKER_PROCESS_SIGSEGV";
        else if (!state || run.code === null) result.errorCode = "DOCKER_EXECUTOR_INTERRUPTED";
      }
    }
    stdout = safeLog(run.stdout, run.truncated);
    stderr = safeLog(run.stderr, run.truncated);
    status = run.stopped ?? (run.code === 0 ? "completed" : "failed");
    const diagnostics = diag(stdout, stderr);
    result = { ...result, exitCode: run.stopped ? null : run.code, truncated: run.truncated, ...diagnostics };
    if (spec.recipe === "bridge-tests" || spec.recipe === "bridge-tests-core") {
      const counts = diagnostics.testCounts;
      const skipped = [...stdout.matchAll(/^\s*ok \d+ - (.+?) # SKIP(?: ([^\n]+))?$/gm)];
      result.skippedTests = skipped.slice(0, 100).map(match => match[1].slice(0, 300));
      if (status === "completed" && (run.truncated || !counts?.pass || counts.fail !== 0 ||
          counts.tests !== counts.pass + counts.skipped || skipped.length !== counts.skipped ||
          skipped.some(match => !match[2]?.startsWith("Optional capability: ")))) {
        status = "failed";
        result.reason = "The registered suite returned incomplete TAP evidence or skipped a required test.";
      }
    }
    if (direct && spec.recipe === "unit-tests" && status === "completed" && !diagnostics.testCounts?.tests) {
      status = "failed";
      result.reason = "The live runner did not report any executed tests.";
    }
    if (spec.recipe === "browser-tests") {
      result.browserTimingsMs = Object.fromEntries([...stdout.matchAll(/(?:^|\n)BRIDGE_BROWSER_TIMING (copy_inputs|copy_dependencies|web_build|playwright) (\d{1,8})(?=\n|$)/g)]
        .map(([, phase, observed]) => [phase, Number(observed)]));
    }
    if (spec.recipe?.startsWith("android-")) result.compilerErrors = androidCompilerErrors(stderr + "\n" + stdout);
    if (status === "failed" && executor.kind === "app-server" && executor.android &&
        /could not connect to the gradle daemon|failed to connect to the gradle daemon/i.test(stderr + "\n" + stdout)) {
      result.reason = "Gradle could not communicate with its local daemon inside the Windows isolation profile.";
    }
    if (isCam05Recipe(spec.recipe) && executor.kind === "app-server" && executor.cam05 && status === "completed" && !cancelled()) {
      stage("rechecking_native_inputs");
      await checkCam05Kit(spec.recipe, executor.cam05, source, cancelled);
      await validateNative();
      const final = await pickProject(record.project, [], true);
      if (!samePath(final.root, current.root) || JSON.stringify(final.buildRunner) !== JSON.stringify(current.buildRunner) ||
          !final.directEngineering?.localChecks.some(check => check.id === spec.checkId && check.recipe === spec.recipe)) {
        throw new BridgeError("CAM05_SDK_CHANGED: owner registration changed during execution.");
      }
      const latest = await checkedSdkInputs(final, spec.checkId, AbortSignal.timeout(60_000));
      if (latest.length !== 1 || latest[0].sha256 !== sdk[0].sha256) throw new BridgeError("CAM05_SDK_CHANGED: SDK pin changed during execution.");
    }
    stage("verifying_source");
    const observed = await (taskSource ? taskSource.observe(current) : capture(registered, record.workspace, spec)).catch(() => null);
    const sourceChanged = !observed || observed.observation !== contents.observation ||
      (!taskSource && (await gitTarget(registered).catch(() => null))?.head !== spec.head);
    result = { ...result, sourceChanged, potentiallyStale: sourceChanged, fingerprintScope: native ? result.fingerprintScope
      : taskSource ? "task_snapshot" : direct ? "registered_source_inputs_live_runtime" : (registered.trustedDeveloper || registered.freedomMode) ? "registered_and_dynamic_inputs" : "registered_inputs", backend: executor.kind };
    if ((taskSource || native) && sourceChanged && status === "completed") {
      status = "failed";
      if (native) result.reason = "CAM05_SOURCE_CHANGED: source changed before result collection.";
    }
    stage("collecting");
    if (spec.nativeMode === "development" && status === "completed" && !cancelled()) {
      const windows = spec.recipe === "cam05-windows-x64";
      const units = [...contents.files.keys()].filter(path => /\.(?:c|cpp|cc|cxx)$/i.test(path)).sort();
      const objects = [];
      let total = 0;
      for (const [index, path] of units.entries()) {
        const file = cam05ResultPath + "/" + index + (windows ? ".obj" : ".o");
        const data = await readExactFile(source, file, artifactLimit - total).catch(() => null);
        if (!data || data.length < 64 || (windows ? data.readUInt16LE() !== 0x8664 :
            data.subarray(0, 7).toString("hex") !== "7f454c46020101" || data.readUInt16LE(16) !== 1 || data.readUInt16LE(18) !== 183))
          throw new BridgeError("CAM05_OUTPUT_INVALID: missing or invalid development object for " + path);
        total += data.length;
        objects.push({ path, bytes: data.length, sha256: digest(data) });
      }
      result.compiledObjects = objects;
    }
    if (spec.nativeMode !== "development" && !direct && (status === "completed" || ((spec.preview || spec.recipe === "browser-tests" || spec.recipe?.startsWith("android-")) && status === "failed")) && !cancelled()) {
      const outputs = executor.kind === "docker"
        ? await collectArtifacts(executor, id, spec, contents.checksum, status === "completed", cancelled)
        : await collectCommandArtifact(id, source, spec, contents.checksum, executor);
      if (native) {
        const { artifacts, ...evidence } = outputs;
        nativeArtifacts = artifacts;
        result = { ...result, ...evidence };
      } else result = { ...result, ...outputs };
      const report = outputs.artifacts.find(artifact => artifact.name === "browser-report.xml" || artifact.name === "android-report.xml");
      if (report) {
        const path = join(folder(id), "artifacts", report.name);
        const stat = await lstat(path);
        if (stat.size <= 8 * 1024 * 1024) Object.assign(result, junitReport(await readFile(path, "utf8")) ?? {});
      }
      if (spec.recipe === "android-unit-tests" && executor.kind === "app-server") Object.assign(result, await androidTestResults(source));
      if (outputs.artifacts.some(artifact => artifact.name === "android-app.json" && artifact.bytes <= 4096)) {
        const metadata = JSON.parse(await readFile(join(folder(id), "artifacts", "android-app.json"), "utf8"));
        if (typeof metadata.applicationId === "string" && /^[\w.-]{1,200}$/.test(metadata.applicationId) &&
          Number.isSafeInteger(metadata.versionCode) && typeof metadata.versionName === "string" &&
          /^[\w.()+ -]{1,120}$/.test(metadata.versionName) && metadata.debuggable === true) {
          result.androidApp = { applicationId: metadata.applicationId, versionCode: metadata.versionCode,
            versionName: metadata.versionName, debuggable: true };
        }
      }
      if (executor.kind === "docker" && executor.android && status === "completed") {
        const testCounts = result.testCounts as { tests?: number } | null | undefined;
        const test = spec.recipe === "android-unit-tests" || spec.recipe === "android-instrumented-tests";
        if (outputs.missingArtifacts.length || (spec.recipe === "android-debug-build" && !result.androidApp) ||
            (test && !(testCounts?.tests && testCounts.tests > 0))) {
          status = "failed";
          result.reason = "The Android command exited successfully but required artifacts could not be verified.";
        }
      }
    }
    if (cancelled() && !run.stopped) status = "cancelled";
  } catch (error) {
    if (cancelled()) status = "cancelled";
    else if (status === "completed") status = "failed";
    result.reason = error instanceof BridgeError ? error.message : "Build runner preparation or result collection failed.";
    if (error instanceof BridgeDiagnosticError && error.code === "WINDOWS_JOB_ADAPTER_UNAVAILABLE_BEFORE_LAUNCH") {
      delete result.workerClosed;
      result.workerLaunchOutcome = "not_started";
      result.errorCode = error.code;
    }
    if (error instanceof ContentPolicyError) result.diagnostic = error.diagnostic;
    if (error instanceof BridgeError) result.errorCode ??= /^((?:SDK|NPM|BRIDGE_TEST_TOOL|CAM05)_[A-Z_]+):/.exec(error.message)?.[1];
  } finally {
    try { stage("cleaning_up"); } catch { /* Continue cleanup and persist the buffered terminal result. */ }
    if (owned && executor.kind === "docker") {
      result.containerCleanupConfirmed = await cleanupContainer(executor, id).catch(() => false);
    }
    if (previewRequest && (!owned || result.containerCleanupConfirmed)) await unlink(previewRequest).catch(() => {});
    if (browserRequest && (!owned || result.containerCleanupConfirmed)) await unlink(browserRequest).catch(() => {});
    if (androidRequest && (!owned || result.containerCleanupConfirmed)) await unlink(androidRequest).catch(() => {});
    if (dependencyRequest && (!owned || result.containerCleanupConfirmed)) await unlink(dependencyRequest).catch(() => {});
    if (sourceSnapshot && (owned ? result.containerCleanupConfirmed : result.workerClosed !== false)) {
      try {
        if (samePath(sourceSnapshot, join(folder(id), "source"))) {
          await rm(await checkedRoot(sourceSnapshot), { recursive: true });
          if (taskSource || native) result.sourceCleanupConfirmed = true;
        }
      } catch { /* Retain a snapshot if its identity or cleanup could not be verified. */ }
    }
    if (commandHome && result.workerClosed !== false) {
      try { await rm(await checkedRoot(commandHome), { recursive: true }); result.commandHomeCleanupConfirmed = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") result.commandHomeCleanupConfirmed = true; }
    }
    endPhase();
    const cleanupPending = result.containerCleanupConfirmed === false ||
      !!((taskSource || native) && sourceSnapshot && !result.sourceCleanupConfirmed) ||
      !!(commandHome && !result.commandHomeCleanupConfirmed);
    if ((taskSource || native) && cleanupPending && status === "completed") status = "failed";
    if (native && status === "completed" && cancelled()) status = "cancelled";
    if (nativeArtifacts && isCam05Recipe(spec.recipe)) {
      if (status === "completed") result.artifacts = nativeArtifacts;
      else await unlink(join(folder(id), "artifacts", cam05Output[spec.recipe])).catch(() => {});
    }
    await finishOwned(record, status, { ...result, stage: status, cleanupPending }, stdout, stderr);
  }
}

async function allowed(id: string, recover = true) {
  const record = row(id);
  const project = await pickProject(record.project, []);
  if (!samePath(project.root, record.root)) throw new BridgeError("The project root changed.");
  if (recover && completionWrites.recover(id)) return row(id);
  const previous = record.result ? JSON.parse(record.result) : null;
  const interrupted = record.state === "running" && !alive(record.pid);
  if (!recover) {
    return interrupted ? { ...record, state: "unavailable" as const,
      result: JSON.stringify({ reason: "Bridge worker stopped before confirming the result.", recoveryPending: true }) } : record;
  }
  if (interrupted || previous?.containerCleanupConfirmed === false) {
    // An interrupted operation is never rerun. Cleanup uses only the locally registered engine and generated name.
    const spec: Spec = JSON.parse(record.spec);
    const executor = spec.backend === "app-server" ? null : await dockerExecutor(project, spec.recipe, true);
    const cleanup = executor && executor.executable === spec.enginePath ? await cleanupContainer(executor, id) : false;
    if (cleanup) {
      const source = join(folder(id), "source");
      try { await rm(await checkedRoot(source), { recursive: true }); } catch { /* Keep unverifiable paths. */ }
      for (const name of ["preview.json", "browser.json", "android.json", "npm-lock.sha256"]) {
        await unlink(join(folder(id), name)).catch(() => {});
      }
    }
    if (interrupted) finish(record, "unavailable", { ...previous, stage: "unavailable", reason: "Bridge stopped before confirming the result.",
      ...(spec.backend === "app-server" ? { workerClosed: false, ...(isCam05Recipe(spec.recipe) && { cleanupPending: true }) }
        : { containerCleanupConfirmed: cleanup, cleanupPending: !cleanup }) },
      record.stdout ?? "", record.stderr ?? "");
    else if (cleanup) confirmCheckCleanup(database(), id, record,
      JSON.stringify({ ...previous, containerCleanupConfirmed: true, cleanupPending: false }));
    return row(id);
  }
  return record;
}

export function startCheckScheduler() {
  if (scheduler || stopping) return;
  const tick = () => { void pumpChecks().catch(() => { /* Next tick retries storage or executor discovery. */ }); };
  scheduler = setInterval(tick, 1500);
  scheduler.unref();
  tick();
}

async function pumpChecks() {
  if (pumping || stopping) return;
  pumping = true;
  try {
    const active = database().prepare(`SELECT id, state, pid FROM check_runs WHERE state='running'
      OR json_extract(result,'$.containerCleanupConfirmed')=0 ORDER BY state='running' DESC, requested LIMIT 12`).all();
    for (const entry of active) {
      if (!alive(entry.pid as number | null)) await allowed(String(entry.id)).catch(() => {});
    }
    const pending = database().prepare("SELECT * FROM check_runs WHERE state IN ('queued','queued_v2') ORDER BY requested,rowid LIMIT 250").all() as Row[];
    const runnerPolicy = pending.length ? (await configuration()).buildRunner : undefined;
    const parallelism = runnerPolicy?.dockerParallelism ?? 1;
    const appParallelism = runnerPolicy?.appServerParallelism ?? 1;
    for (const queued of pending) {
      if (stopping) break;
      const spec: Spec = JSON.parse(queued.spec);
      const budget = spec.backend === "docker" && parallelism > 1 ? await dockerBudget(spec, queued.project).catch(() => null) : null;
      const claim = transaction(() => {
        const current = row(queued.id);
        if (!isQueued(current.state)) return false;
        const prerequisites = (spec.requiresCheckRunIds ?? []).map(row);
        if (prerequisites.some(record => !isQueued(record.state) && !["running", "completed"].includes(record.state) ||
            (record.state === "completed" && JSON.parse(record.result ?? "{}").sourceChanged !== false))) {
          finish(current, "unavailable", { reason: "A prerequisite check failed, was cancelled, or became stale." });
          return false;
        }
        if (prerequisites.some(record => record.state !== "completed")) return false;
        const active = database().prepare(`SELECT spec FROM check_runs WHERE state='running' AND json_extract(spec,'$.backend')=?`)
          .all(spec.backend ?? "");
        if (spec.backend === "docker") {
          if (database().prepare("SELECT 1 FROM check_runs WHERE json_extract(result,'$.containerCleanupConfirmed')=0 LIMIT 1").get()) return false;
          if (active.length >= (budget ? parallelism : 1)) return false;
          if (budget && active.length) {
            const need = resources(spec);
            for (const { spec } of active) {
              const used = resources(JSON.parse(String(spec)));
              need.cpus += used.cpus;
              need.memory += used.memory;
            }
            if (need.cpus > budget.cpus || need.memory > budget.memory || freemem() < gib) return false;
          }
        } else if (active.length >= appParallelism || (active.length && freemem() < gib)) return false;
        return database().prepare("UPDATE check_runs SET state='running',started=?,pid=? WHERE id=? AND state IN ('queued','queued_v2') AND cancelled=0")
          .run(Date.now(), process.pid, queued.id).changes === 1;
      });
      if (!claim) continue;
      const work = (async () => {
        try {
          const project = await pickProject(queued.project, [], true);
          const check = project.directEngineering?.localChecks.find(x => x.id === spec.checkId);
          const executor = spec.recipe && await executorFor(project, spec.recipe);
          if (!samePath(project.root, queued.root) || !check || check.recipe !== spec.recipe ||
              !executor || executor.kind !== spec.backend || executor.executable !== spec.enginePath ||
              (spec.executorHash && spec.executorHash !== digest(JSON.stringify(executor))) ||
              (spec.preview && !spec.previewRequest)) {
            throw new BridgeError("The queued executor policy changed. Submit the check again.");
          }
          const timeoutSeconds = check.recipe === "browser-tests"
            ? browserCheckTimeout(check.timeoutSeconds, check.fullBrowserTimeoutSeconds, spec.selection)
            : check.timeoutSeconds;
          // Execution owns its terminal write. A storage failure rejects the job.
          return execute(queued.id, project, executor, timeoutSeconds, spec.previewRequest);
        } catch (error) {
          await finishOwned({ id: queued.id, state: "running", pid: process.pid }, "unavailable",
            { stage: "unavailable", reason: error instanceof BridgeError ? error.message : "Queued check could not be started." });
        }
      })();
      jobs.set(queued.id, work);
      void work.finally(() => {
        jobs.delete(queued.id);
        void pumpChecks().catch(() => {});
      }).catch(() => {});
    }
  } finally { pumping = false; }
}

async function planCheck(input: Target) {
  const workspace = "workspaceId" in input ? await checkWorkspace(input.workspaceId) : null;
  const id = randomUUID();
  if ("workspaceId" in input && input.revision !== undefined && input.revision !== workspace?.revision) throw new BridgeError("Workspace revision changed.");
  const project = workspace?.project ?? await pickProject((input as { projectId: string }).projectId, []);
  if (project.buildRunner?.privateJvmReplay?.checkId === input.checkId)
    throw new BridgeError("Private JVM replay has no accepted private runner.");
  const check = project.directEngineering?.localChecks.find(({ id }) => id === input.checkId);
  if (!check) throw new BridgeError("Check is unavailable under local project policy.");
  const preview = "preview" in input ? input.preview : undefined;
  const previewText = preview && JSON.stringify(preview);
  if (previewText && redact(previewText) !== previewText) throw new BridgeError("Preview values must be synthetic.");
  if ((check.recipe === "visual-preview") !== Boolean(preview)) {
    throw new BridgeError("The visual recipe requires start_browser_preview.");
  }
  const selection = input.selection;
  if (selection && check.recipe !== "browser-tests") throw new BridgeError("selection is only available for the browser-tests recipe.");
  if (selection?.file && (!/^web\/e2e\/.+\.(?:spec|test)\.[cm]?[jt]sx?$/.test(selection.file) || !allowsFile(project, selection.file))) {
    throw new BridgeError("selection.file must be an approved browser test under web/e2e.");
  }
  if (selection?.failedFromCheckRunId) await previousBrowserResult(project.id, selection.failedFromCheckRunId);
  const advisory = "expectedHead" in input ? await prepareProjectCheck(input.projectId, input.expectedHead, input.checkId) : null;
  const git = advisory?.git ?? await gitTarget(project).catch(() => null);
  const recipe = check.recipe;
  const nativeMode = isCam05Recipe(recipe) ? nativePolicy(() => cam05Mode(
    project.buildRunner?.cam05?.[recipe], check.id, git?.head ?? null, !!workspace,
    "workspaceId" in input ? input.revision ?? null : null, input.executionMode === "direct")) : undefined;
  const executor = project.allowTasks && check.recipe ? await executorFor(project, check.recipe) : null;
  if (input.executionMode === "direct") {
    if (sdkInputsForCheck(project, check.id).length)
      throw new BridgeError("SDK_INPUTS_REQUIRE_ISOLATION: run this registered check in Isolated Mode.");
    if (workspace || executor?.kind !== "app-server" || (check.recipe !== "typecheck" && check.recipe !== "unit-tests"))
      throw new BridgeError("Direct checks require the live project and a registered App Server typecheck or unit-test recipe.");
    await directGrants(project, [], "ask");
  }
  const spec: Spec = { executionMode: input.executionMode, checkId: check.id, head: git?.head ?? null, revision: workspace?.revision ?? null, recipe: check.recipe, enginePath: executor?.executable, backend: executor?.kind,
    executorHash: executor && digest(JSON.stringify(executor)) || undefined,
    preview: preview && { screenshots: preview.actions.filter(action => action.kind === "screenshot").length }, previewRequest: preview, selection };
  if (executor?.kind === "docker" && (selection?.workers ?? 1) > 2) {
    const budget = await dockerBudget(spec, project.id);
    if (!budget) throw new BridgeError("Docker resource capacity could not be verified for more than two Playwright workers. " + (capacityError ?? ""));
    const required = resources(spec);
    if (required.cpus > budget.cpus || required.memory > budget.memory) {
      throw new BridgeError("Requested Playwright workers exceed the verified Docker CPU or memory capacity.");
    }
  }
  const workspaceId = "workspaceId" in input ? input.workspaceId : null;
  if (nativeMode) {
    spec.nativeMode = nativeMode;
    if (nativeMode === "development") spec.nativeSourceHash = (await capture(project, workspaceId, spec)).checksum;
  }
  const available = Boolean(executor && git && !stopping && ("expectedHead" in input || input.revision !== undefined));
  return { id, project, workspaceId, spec, available, advisory, check };
}

type CheckPlan = Pick<Awaited<ReturnType<typeof planCheck>>, "id" | "project" | "workspaceId" | "spec" | "available">;

function enqueue(plans: CheckPlan[], immediateTask = false) {
  transaction(() => {
    // Never queue a job whose immutable buffers and cancellation belong to a live turn.
    // Claim only an idle runner, using the same transaction and reservations as normal checks.
    if (immediateTask && (stopping || database().prepare("SELECT 1 FROM check_runs WHERE state IN ('queued','queued_v2','running') LIMIT 1").get()))
      throw new BridgeError("The registered check runner is busy.");
    if (Number(database().prepare("SELECT count(*) AS n FROM check_runs WHERE state IN ('queued','queued_v2','running')").get()?.n) + plans.length > 250) {
      throw new BridgeError("The active check queue is full.");
    }
    if (plans.some(plan => plan.available)) {
      for (const plan of plans) if (plan.available && database().prepare("SELECT 1 FROM direct_reservations WHERE root=?").get(plan.project.root))
        throw new BridgeError("A direct writer is active or requires local recovery.");
      const retained = database().prepare(`SELECT
        (SELECT coalesce(sum(length(CAST(stdout AS BLOB)) + length(CAST(stderr AS BLOB))),0) FROM check_runs) +
        (SELECT coalesce(sum(json_extract(a.value,'$.bytes')),0) FROM check_runs c, json_each(c.result,'$.artifacts') a) AS n`).get();
      if (Number(retained?.n) >= retentionLimit) throw new BridgeError("Check log and artifact retention limit reached. Archive old runs locally.");
      const writes = database().prepare("SELECT root FROM project_operations WHERE state IN ('applying','reverting','committing','pushing','recovery_required','commit_index_recovery')").all();
      const gitActions = database().prepare("SELECT root FROM git_actions WHERE state IN ('running','recovery_required')").all();
      const structural = database().prepare("SELECT root FROM structural_operations WHERE state IN ('applying','recovering','recovery_required')").all();
      if ([...writes, ...gitActions, ...structural].some(({ root }) => plans.some(plan => samePath(String(root), plan.project.root)))) {
        throw new BridgeError("A repository operation is active or requires recovery.");
      }
    }
    const db = database();
    for (const { id, project, spec, workspaceId, available } of plans) {
      const state = immediateTask ? "running" : available ? currentQueue : "unavailable";
      const pid = immediateTask ? process.pid : null;
      insertCheckRun(db, id, project.id, project.root, workspaceId, JSON.stringify(spec), state, Date.now(), pid);
      if (immediateTask) db.prepare("UPDATE check_runs SET started=requested WHERE id=?").run(id);
      if (!available) finish({ id, state, pid }, "unavailable", { reason: "A local isolated runner and exact code revision are required." });
    }
  });
  if (!immediateTask && plans.some(plan => plan.available)) {
    startCheckScheduler();
    void pumpChecks().catch(() => { /* The scheduler retries against the durable queue. */ });
  }
}

function taskCheckPolicy(project: Project, checkId: string, paths: string[]) {
  const runner = project.buildRunner;
  const check = project.directEngineering?.localChecks.find(item => item.id === checkId);
  if (!project.trustedDeveloper || !project.allowTasks || !runner?.taskCheckIds?.includes(checkId) ||
      check?.recipe !== "typecheck" || !runner.appServer || runner.dependencyCache || sdkInputsForCheck(project, checkId).length ||
      runner.workspaceSourceRoots.length || !runner.inputs.includes("web/package-lock.json") ||
      !runner.inputs.includes("web/tsconfig.json")) return false;
  const files = new Set(paths);
  return paths.length <= projectBudgets(project).buildFiles && new Set(paths.map(path => path.toLowerCase())).size === paths.length &&
    runner.inputs.length === paths.length && runner.inputs.every(path => {
      requireBuildPath(path);
      return !binaryKinds.test(path) && files.has(path) && allowsFile(project, path, true);
    });
}

function taskCheckHash(project: Project, checkId: string, executor: Executor) {
  const check = project.directEngineering?.localChecks.find(item => item.id === checkId);
  return digest(JSON.stringify([project.id, project.root, project.buildRunner, check, executor]));
}

export async function taskCheckRegistration(project: Project, checkId: string, paths: string[], lockfile?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!taskCheckPolicy(project, checkId, paths)) return null;
  if (lockfile !== undefined && digest(lockfile) !== project.buildRunner?.appServer?.lockfileSha256) return null;
  const executor = await commandExecutor(project, "typecheck", signal);
  const check = project.directEngineering?.localChecks.find(item => item.id === checkId);
  return executor && { executor, hash: taskCheckHash(project, checkId, executor), timeoutSeconds: Math.min(check?.timeoutSeconds ?? 120, 120) };
}

export async function taskCheckSnapshot(project: Project, cwd: string, paths: string[], signal: AbortSignal) {
  return captureTaskCheck(cwd, paths, path => approvedInput({ ...project, root: cwd }, path, false), signal);
}

export async function runTaskCheck(taskId: string, project: Project, cwd: string, paths: string[], checkId: string,
  pinned: { hash: string; timeoutSeconds: number }, parent: AbortSignal): Promise<TaskCheckReceipt> {
  const { hash: registrationHash, timeoutSeconds: seconds } = pinned;
  const timeout = AbortSignal.timeout(seconds * 1000);
  const signal = AbortSignal.any([parent, timeout]);
  const observe = (policy: Project) => taskCheckSnapshot(policy, cwd, paths, signal);
  const stopped = (): "cancelled" | "timed_out" | undefined => parent.aborted ? "cancelled" : timeout.aborted ? "timed_out" : undefined;
  try {
    const current = await pickProject(project.id, paths, true);
    const registration = await taskCheckRegistration(current, checkId, paths, undefined, signal);
    if (!registration || registration.hash !== registrationHash) throw new BridgeError("Task check registration changed.");
    const { executor } = registration;
    const contents = await observe(current);
    signal.throwIfAborted();
    const id = randomUUID();
    const spec: Spec = { taskId, checkId, head: null, revision: null, recipe: "typecheck", backend: "app-server",
      enginePath: executor.executable, executionMode: "isolated" };
    enqueue([{id, project: current, workspaceId: null, spec, available: true}], true);
    const job = execute(id, current, executor, seconds, undefined, {contents, observe, signal, registrationHash});
    jobs.set(id, job);
    try { await job; } finally { jobs.delete(id); }
    const record = row(id);
    const result = JSON.parse(record.result ?? "{}");
    const status = stopped() ?? (record.state === "timed_out" || record.state === "cancelled" ? record.state :
      result.sourceChanged ? "stale" : record.state === "completed" && result.sourceChanged === false &&
      result.checkedSourceHash === contents.checksum && result.exitCode === 0 && result.workerClosed === true ? "passed" :
      record.state === "failed" ? "failed" : "unavailable");
    return {checkId, checkRunId:id, sourceHash:contents.checksum, registrationHash, exitCode:result.exitCode ?? null, status};
  } catch (error) {
    const status = stopped();
    if (status) return {checkId, status};
    throw error;
  }
}

export async function runRegisteredCheck(input: Target) {
  const plan = await planCheck(input);
  enqueue([plan]);
  const { id, available, advisory, check } = plan;
  if (!available) {
    return { ...advisory, ...visible(row(id)), state: "requires_local_owner", automatedExecution: false, instructions: redact(check.instructions) };
  }
  return { ...visible(row(id)), automatedExecution: true };
}

export async function runCheckProfile(input: Omit<Extract<Target, { projectId: string }>, "checkId"> |
    Omit<Extract<Target, { workspaceId: string }>, "checkId">, profileId: string) {
  const project = "workspaceId" in input ? (await checkWorkspace(input.workspaceId)).project : await pickProject(input.projectId, []);
  const profile = project.directEngineering?.checkProfiles[profileId];
  if (!profile) throw new BridgeError("The check profile is not registered for this project.");
  const graph = new Map(profile.map(node => [node.checkId, node.after]));
  if (graph.size !== profile.length) throw new BridgeError("The local check profile contains duplicate checks.");
  const sorted: string[] = [];
  while (sorted.length < graph.size) {
    const next = [...graph].filter(([id, after]) => !sorted.includes(id) && after.every(dependency => sorted.includes(dependency)));
    if (!next.length) throw new BridgeError("The local check profile has a cycle or an unknown prerequisite.");
    sorted.push(...next.map(([id]) => id));
  }
  const profileRunId = randomUUID();
  const plans = [];
  const ids = new Map<string, string>();
  const sourceHashes = new Map<string, string>();
  for (const checkId of sorted) {
    const plan = await planCheck({ ...input, checkId } as Target);
    if (!plan.available || plan.project.id !== project.id || !samePath(plan.project.root, project.root) ||
        JSON.stringify(plan.project.directEngineering?.checkProfiles[profileId]) !== JSON.stringify(profile)) {
      throw new BridgeError("The profile or one of its check executors is unavailable under local policy.");
    }
    ids.set(checkId, plan.id);
    const sourceScope = isCam05Recipe(plan.spec.recipe) ? "native/" + plan.spec.checkId : plan.spec.recipe?.startsWith("android-") ? plan.spec.recipe : "web";
    let sourceHash = sourceHashes.get(sourceScope);
    if (!sourceHash) {
      sourceHash = plan.spec.nativeSourceHash ?? (await capture(plan.project, plan.workspaceId, plan.spec)).checksum;
      sourceHashes.set(sourceScope, sourceHash);
    }
    Object.assign(plan.spec, { profileId, profileRunId, profileSourceHash: sourceHash,
      requiresCheckRunIds: graph.get(checkId)!.map(id => ids.get(id)!) });
    plans.push(plan);
  }
  enqueue(plans);
  return checkProfileStatus(profileRunId);
}

export async function checkProfileStatus(profileRunId: string) {
  const rows = database().prepare("SELECT * FROM check_runs WHERE json_extract(spec,'$.profileRunId')=? ORDER BY rowid LIMIT 12")
    .all(profileRunId) as Row[];
  if (!rows.length) throw new BridgeError("Unknown check profile run.");
  const first = await allowed(rows[0].id);
  const states = rows.map(record => visible(row(record.id)));
  const terminal = states.filter(record => !["queued", "running"].includes(record.status));
  return { profileRunId, profileId: (JSON.parse(first.spec) as Spec).profileId, projectId: first.project,
    status: terminal.length === states.length ? (terminal.every(record => record.status === "completed") ? "completed" : "failed") : "running",
    completedChecks: terminal.length, totalChecks: states.length, checks: states };
}

async function previousBrowserResult(projectId: string, id: string) {
  const previous = await allowed(id);
  if (previous.project !== projectId || JSON.parse(previous.spec).recipe !== "browser-tests" || previous.state !== "failed") {
    throw new BridgeError("failedFromCheckRunId must be a failed browser run in this project.");
  }
  const artifacts: Artifact[] = previous.result ? JSON.parse(previous.result).artifacts ?? [] : [];
  const receipt = artifacts.find(artifact => artifact.name === "browser-last-run.json");
  if (!receipt || receipt.bytes > 128 * 1024) throw new BridgeError("Previous run has no retained failed-test receipt.");
  const path = join(folder(id), "artifacts", receipt.name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== receipt.bytes || !samePath(await realpath(path), path)) {
    throw new BridgeError("The failed-test receipt changed.");
  }
  const contents = await readFile(path);
  if (digest(contents) !== receipt.checksum) throw new BridgeError("The failed-test receipt changed.");
  const result = lastBrowserRun.safeParse(JSON.parse(contents.toString("utf8")));
  if (!result.success) throw new BridgeError("Previous run has no supported failed-test IDs.");
  return result.data;
}

export async function checkStatus(id: string) { return visible(await allowed(id)); }

export async function waitForCheck(id: string, timeoutMs: number, signal: AbortSignal) {
  const { snapshot, waitTimedOut } = await waitForOperation("check:" + id, timeoutMs, signal, async () => {
    const record = await allowed(id, false);
    return { value: record, pending: isQueued(record.state) || record.state === "running", local: jobs.has(id) };
  });
  return { ...(waitTimedOut ? visible(snapshot) : checkResultView(snapshot)), waitTimedOut };
}

function checkResultView(record: Row) {
  return { ...visible(record), ...(record.result ? JSON.parse(record.result) : {}),
    stdout: record.stdout?.slice(0, 4096) ?? "", stderr: record.stderr?.slice(0, 4096) ?? "" };
}

export async function checkResult(id: string) { return checkResultView(await allowed(id)); }

export async function checkLogs(id: string, stream: "stdout" | "stderr", offset: number, limit: number) {
  const record = await allowed(id), output = record[stream] ?? "";
  const next = Math.min(output.length, offset + limit);
  return { checkRunId: id, stream, offset, text: output.slice(offset, next), nextOffset: next < output.length ? next : null,
    readThrough: next, live: record.state === "running", truncated: record.result ? Boolean(JSON.parse(record.result).truncated) : false };
}

export async function cancelCheck(id: string) {
  await allowed(id);
  if (transaction(() => cancelCheckRun(database(), id, Date.now()))) operationChanged("check:" + id);
  return visible(row(id));
}

export async function checkArtifacts(projectId: string, id: string, copy?: { path: string; checksum: string }) {
  const record = await allowed(id);
  if (record.project !== projectId) throw new BridgeError("Check belongs to another project.");
  const artifacts: Artifact[] = record.result ? JSON.parse(record.result).artifacts ?? [] : [];
  if (!copy) return { checkRunId: id, artifacts };
  if (copy.path === "app-debug.apk" && record.state !== "completed") throw new BridgeError("APK export requires a completed Android build.");
  const project = await pickProject(projectId, [], true);
  if (!project.buildRunner || basename(copy.path) !== copy.path) throw new BridgeError("Artifact export is outside current policy.");
  const artifact = artifacts.find(({ name, checksum }) => name === copy.path && checksum === copy.checksum);
  if (!artifact) throw new BridgeError("Unknown or changed check artifact.");
  const root = await workspaceExportRoot();
  const source = join(folder(id), "artifacts", artifact.name);
  const stat = await lstat(source);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== artifact.bytes || !samePath(await realpath(source), source)) throw new BridgeError("Saved artifact changed.");
  const data = await readFile(source);
  if (digest(data) !== copy.checksum) throw new BridgeError("Saved artifact changed.");
  const name = "check-" + id + "-" + artifact.name;
  try { await publishFile(join(root, name), data, copy.checksum); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BridgeError("Could not export without overwriting a file.");
    throw error;
  }
  return { checkRunId: id, artifact, exportedFile: name };
}

export async function previewArtifact(id: string, name: string) {
  const record = await allowed(id), spec: Spec = JSON.parse(record.spec);
  const project = await pickProject(record.project, []);
  if (spec.recipe !== "visual-preview" || !project.allowTasks || !project.buildRunner ||
      !project.directEngineering?.localChecks.some(check => check.id === spec.checkId && check.recipe === spec.recipe)) {
    throw new BridgeError("This visual preview is outside current project policy.");
  }
  const outputs: Artifact[] | undefined = record.result ? JSON.parse(record.result).artifacts : undefined;
  const artifact = outputs?.find(entry => entry.name === name);
  const limit = name === "preview-report.json" ? 64 * 1024 : 2 * 1024 * 1024;
  if (!artifact || artifact.bytes > limit) throw new BridgeError("The requested preview artifact is unavailable.");
  const path = join(folder(id), "artifacts", name);
  const stat = await lstat(path).catch(() => null);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== artifact.bytes || !samePath(await realpath(path), path)) {
    throw new BridgeError("The preview artifact changed on disk.");
  }
  const contents = await readFile(path);
  if (digest(contents) !== artifact.checksum) throw new BridgeError("The preview artifact changed on disk.");
  return contents;
}

export async function shutdownChecks() {
  stopping = true;
  clearInterval(scheduler);
  await Promise.allSettled(jobs.values());
}
