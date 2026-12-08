import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { redact, secretDiagnostics, type SecretDiagnostic } from "./secrets.js";
export { redact, secretDiagnostics } from "./secrets.js";

export class BridgeError extends Error {}
export class BridgeDiagnosticError extends BridgeError {
  constructor(readonly code: string, readonly stage: string, message: string, readonly systemCode?: string) {
    super(message);
  }
}
export class ContentPolicyError extends BridgeError {
  constructor(readonly diagnostic: SecretDiagnostic | { code: string; rule: string; path?: string; line?: number; column?: number }) {
    super([diagnostic.code, diagnostic.rule, diagnostic.path,
      diagnostic.line === undefined ? undefined : "line " + diagnostic.line +
        (diagnostic.column === undefined ? "" : ", column " + diagnostic.column)].filter(Boolean).join(" | "));
  }
}

export function requireSafeText(text: string, path: string, limit: number, project?: Project) {
  if (Buffer.byteLength(text) > limit) throw new ContentPolicyError({ code: "file_too_large", rule: "max_utf8_bytes", path });
  if (text.includes("\0")) throw new ContentPolicyError({ code: "binary_file", rule: "nul_byte", path });
  if (Buffer.from(text).toString("utf8") !== text) throw new ContentPolicyError({ code: "invalid_utf8", rule: "utf8_round_trip", path });
  const findings = secretDiagnostics(text, path, project?.reviewedContent[path]);
  const secret = findings.find(finding => finding.confidence === "confirmed") ?? findings[0];
  if (secret) throw new ContentPolicyError(secret);
}

export const projectId = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const taskId = z.uuid();
export const relativePath = z.string().min(1).max(240);
export const paths = z.array(relativePath).min(1).max(64);
export const profileId = z.enum(["sonya", "ivan"]);
export type ProfileId = z.infer<typeof profileId>;
export const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const taskTimeout = z.number().int().min(1).max(7 * 24 * 3600).nullable();
export const reasoningEffort = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const modelPolicy = z.strictObject({
  defaultModel: modelName.optional(), defaultReasoningEffort: reasoningEffort.optional(),
  allowedModels: z.array(modelName).min(1).max(100).optional(),
  allowedReasoningEfforts: z.array(reasoningEffort).min(1).max(20).optional(),
});
const profilePolicy = z.strictObject({
  expectedAccountFingerprint: z.string().regex(/^acct_[a-f0-9]{32}$/).optional(),
  enabled: z.boolean(), readProjects: z.array(projectId).max(24), editProjects: z.array(projectId).max(24),
}).extend(modelPolicy.shape);
const gitBranch = z.string().max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_/-]*$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const absolutePath = z.string().refine(isAbsolute);
export const buildRecipe = z.enum(["typecheck", "unit-tests", "web-build", "browser-tests", "visual-preview",
  "android-debug-build", "android-unit-tests", "android-lint", "android-instrumented-tests"]);
export const fileLimit = 128 * 1024;
export const freedomDefaults = { fileBytes: 4 * 1024 * 1024, snapshotBytes: 40 * 1024 * 1024 };
export const projectFileLimit = (project: Project) => project.freedomMode?.fileBytes ?? fileLimit;
const configSchema = z.strictObject({
  defaultProfile: profileId.default("sonya"),
  codexProfiles: z.strictObject({ sonya: profilePolicy.optional(), ivan: profilePolicy.optional() }).default({}),
  workspaceExportDirectory: z.string().refine(isAbsolute).optional(),
  buildRunner: z.strictObject({
    dockerExecutable: absolutePath.optional(),
    appServerParallelism: z.number().int().positive().default(1),
    dockerParallelism: z.number().int().min(1).max(3).default(1),
    appServer: z.strictObject({ executable: absolutePath, checksum: sha256 }).optional(),
  }).optional(),
  taskTimeouts: z.strictObject({ edit: taskTimeout.optional(), ask: taskTimeout.optional(), review: taskTimeout.optional() }).default({}),
  taskParallelism: z.number().int().positive().nullable().default(2),
  captureRateLimits: z.boolean().default(false),
  gitExecutable: z.string().refine(isAbsolute).optional(),
  model: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  projects: z.array(z.strictObject({
    id: projectId,
    label: z.string().min(1).max(80),
    root: z.string().refine(isAbsolute),
    files: z.array(z.string()).max(256),
    readOnlyFiles: z.array(relativePath).max(100).default([]),
    readRoots: z.array(z.string()).max(16).default([]),
    freedomMode: z.strictObject({ fileBytes: z.number().int().positive().max(64 * 1024 * 1024).default(freedomDefaults.fileBytes),
      snapshotBytes: z.number().int().positive().max(256 * 1024 * 1024).default(freedomDefaults.snapshotBytes) }).optional(),
    archivedPaths: z.array(relativePath).max(64).default([]),
    binaryResources: z.array(relativePath).max(256).default([]),
    mcpArtifactFiles: z.array(relativePath).max(32).default([]),
    structuralTextFiles: z.array(relativePath).max(256).default([]),
    workflowWriteFiles: z.array(relativePath).max(32).default([]),
    sessions: z.array(z.strictObject({
      id: taskId,
      profileId: profileId.default("sonya"),
      label: z.string().min(1).max(100),
      readHistory: z.boolean().default(false),
      readUsageMetadata: z.boolean().default(false),
      allowFork: z.boolean().default(false),
    })).max(25).default([]),
    allowTasks: z.boolean().default(false),
    trustedDeveloper: z.boolean().default(false),
    directDevelopment: z.strictObject({ readOnly: z.boolean().default(false), files: paths.optional().default([]),
      writeRoots: z.array(relativePath).max(16).default([]), readRoots: z.array(relativePath).max(24).default([]),
      runtimeRoots: z.array(absolutePath).max(16).default([]), executableDirectories: z.array(absolutePath).max(12).default([]),
      excludedPaths: z.array(relativePath).max(32).default([]),
      readOnlyPaths: z.array(relativePath).max(32).default([]),
    }).optional(),
    reviewedContent: z.record(relativePath, z.array(sha256).min(1).max(32)).default({}),
    buildRunner: z.strictObject({
      imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
      appServer: z.strictObject({ dependencies: absolutePath, lockfileSha256: sha256 }).optional(),
      dependencyCache: z.strictObject({
        update: z.enum(["offline", "public_registry"]).default("offline"),
        seed: z.strictObject({ manifest: absolutePath, lockfile: absolutePath, sha256,
          windowsRuntime: z.strictObject({ platform: z.literal("win32"), architecture: z.enum(["x64", "arm64", "ia32"]),
            node: z.string().regex(/^v[0-9]+[.][0-9]+[.][0-9]+$/), abi: z.string().regex(/^[0-9]+$/) }).optional(),
        }).optional(),
        windowsNpm: z.strictObject({ script: absolutePath, checksum: sha256 }).optional(),
      }).optional(),
      inputs: z.array(relativePath).min(1).max(4000),
      workspaceSourceRoots: z.array(relativePath).max(16).default([]),
      reviewedInputs: z.record(relativePath, sha256).default({}),
      androidDocker: z.strictObject({
        imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        debugMode: z.enum(["native", "capacitor"]).default("native"),
        testMode: z.enum(["native", "capacitor"]).default("native"),
        layout: z.enum(["standard", "fableshot"]).default("standard"),
        instrumented: z.boolean().default(false),
        inputs: z.array(relativePath).max(4000), sourceRoots: z.array(relativePath).max(16).default([]),
        capacitorInputs: z.array(relativePath).max(4000).default([]), capacitorSourceRoots: z.array(relativePath).max(16).default([]),
      }).optional(),
      android: z.strictObject({
        sdk: absolutePath, cache: absolutePath, powershell: absolutePath, powershellSha256: sha256,
        jdk17: absolutePath, jdk21: absolutePath.optional(),
        gradle: absolutePath, capacitorWrapper: absolutePath.optional(), npmRoot: absolutePath.optional(), mode: z.enum(["native", "capacitor"]).default("native"),
        inputs: z.array(relativePath).max(4000), sourceRoots: z.array(relativePath).max(16).default([]),
        capacitorInputs: z.array(relativePath).max(4000).default([]), capacitorSourceRoots: z.array(relativePath).max(16).default([]),
      }).optional(),
    }).optional(),
    buildArtifacts: z.array(relativePath).max(12).default([]),
    workflow: z.strictObject({
      branch: gitBranch,
      releaseWorkflows: z.strictObject({
        sign: z.strictObject({ file: z.string().regex(/^[A-Za-z0-9_-]+\.ya?ml$/), sha256 }).optional(),
        publish: z.strictObject({ file: z.string().regex(/^[A-Za-z0-9_-]+\.ya?ml$/), sha256 }).optional(),
      }).optional(),
      pushRemote: z.strictObject({ name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/),
        httpsUrl: z.string().url().max(300) }).optional(),
    }).optional(),
    directEngineering: z.strictObject({
      allowCreate: z.boolean().default(false), allowDelete: z.boolean().default(false),
      localChecks: z.array(z.strictObject({ id: projectId, instructions: z.string().min(1).max(500), recipe: buildRecipe.optional(),
        timeoutSeconds: taskTimeout.default(600) })).max(20).default([]),
      checkProfiles: z.record(projectId, z.array(z.strictObject({ checkId: projectId,
        after: z.array(projectId).max(12).default([]) })).min(1).max(12)).default({}),
    }).optional(),
  })).max(24),
});
export type Project = z.output<typeof configSchema>["projects"][number];

function folded(path: string) {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function samePath(left: string, right: string) {
  return isAbsolute(left) && isAbsolute(right) && folded(resolve(left)) === folded(resolve(right));
}

// Reject Win32 aliases even on POSIX so a portable policy means the same thing.
export function safePath(path: string) {
  const publicConfig = /^(?:\.(?:gitattributes|gitignore|editorconfig|rgignore)|[A-Za-z0-9_/-]+\/\.gitignore|\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml)$/.test(path);
  if (path.length > 240 || path.split("/").some((part) =>
    !part || /^ |[. ]$/.test(part) || (part.startsWith(".") && !publicConfig) || /[\\:<>"|?*~\x00-\x1f\x7f]/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
    || /^(?:node_modules|credentials?|secrets?|auth)(?:\.|$)/i.test(part)
    || /(?:^|\.)env(?:\.|$)|\.(?:pem|key|p12|pfx|jks|keystore|p8|ppk|pkcs12|kdbx|der|sig)$/i.test(part)
    || /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|local\.properties|(?:signing|keystore)[-.].*properties)$/i.test(part)
    || part !== part.normalize("NFC"))) {
    throw new BridgeError("Path is outside the Bridge file policy.");
  }
  return path;
}

export function localPath(variable: string, fallback: string) {
  const path = process.env[variable] || fallback;
  if (!isAbsolute(path)) throw new BridgeError(variable + " must be an absolute local path.");
  return resolve(path);
}

export const stateRoot = localPath("CODEX_BRIDGE_STATE", join(homedir(), ".codex-bridge"));
export const configPath = localPath("CODEX_BRIDGE_CONFIG", join(stateRoot, "projects.json"));

export async function configuration() {
  const file = await lstat(configPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!file) return configSchema.parse({ projects: [] });
  if (!file.isFile() || file.size > 128 * 1024) throw new BridgeError("Invalid local project configuration.");
  return validateConfiguration(JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/, "")));
}

export function validateConfiguration(value: unknown) {
  const config = configSchema.safeParse(value);
  if (!config.success) throw new BridgeError("Invalid local project configuration.");
  const ids = new Set();
  for (const project of config.data.projects) {
    if (ids.has(project.id)) throw new BridgeError("Duplicate project id.");
    ids.add(project.id);
    const files = new Set(project.files.map((path) => folded(safePath(path))));
    if (files.size !== project.files.length) throw new BridgeError("Duplicate project file.");
    for (const path of project.readOnlyFiles) safePath(path);
    if (project.directDevelopment) {
      for (const path of [...project.directDevelopment.files, ...project.directDevelopment.readRoots, ...project.directDevelopment.writeRoots]) safePath(path);
    }
    for (const root of project.readRoots) safePath(root);
    if (new Set(project.archivedPaths.map(path => folded(safePath(path)))).size !== project.archivedPaths.length) throw new BridgeError("Duplicate archived path.");
    if (new Set(project.structuralTextFiles.map(path => folded(safePath(path)))).size !== project.structuralTextFiles.length ||
        project.structuralTextFiles.some(path => !structuralTextCandidate(path))) throw new BridgeError("Invalid structural text allowlist.");
    if (new Set(project.binaryResources.map(path => folded(safePath(path)))).size !== project.binaryResources.length ||
        project.binaryResources.some(path => !/\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|jar)$/i.test(path) ||
          /(?:^|\/)(?:private|personal|backups?|archives?|build|dist|artifacts|secrets?|credentials?)(?:\/|$)/i.test(path))) {
      throw new BridgeError("Invalid binary resource allowlist.");
    }
    if (project.workflowWriteFiles.some(path => !/^\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml$/.test(safePath(path)))) {
      throw new BridgeError("Protected workflow writes require exact GitHub Actions workflow paths.");
    }
    for (const artifact of project.buildArtifacts) safePath(artifact);
    const inputs = project.buildRunner?.inputs.map((path) => folded(safePath(path))) ?? [];
    if (new Set(inputs).size !== inputs.length) throw new BridgeError("Duplicate build input.");
    const workspaceRoots = project.buildRunner?.workspaceSourceRoots ?? [];
    if (new Set(workspaceRoots.map(root => folded(safePath(root)))).size !== workspaceRoots.length ||
        workspaceRoots.some(root => !withinReadableScope({ ...project, archivedPaths: [] }, root))) {
      throw new BridgeError("Workspace build source roots must be within the project's readable roots.");
    }
    const reviewed = Object.keys(project.buildRunner?.reviewedInputs ?? {});
    if (reviewed.length > 24 || reviewed.some((path) => !project.buildRunner?.inputs.includes(path))) {
      throw new BridgeError("Reviewed build inputs must be part of the owner manifest.");
    }
    for (const android of [project.buildRunner?.android, project.buildRunner?.androidDocker]) {
      if (android) for (const path of [...android.inputs, ...android.sourceRoots, ...android.capacitorInputs, ...android.capacitorSourceRoots]) safePath(path);
    }
    const contentPaths = Object.keys(project.reviewedContent);
    if (contentPaths.length > 256 || contentPaths.some(path => !allowsFile({ ...project, archivedPaths: [] }, path) && !project.buildRunner?.inputs.includes(path))) {
      throw new BridgeError("Content findings must refer to an allowed path.");
    }
    const destination = project.workflow?.pushRemote?.httpsUrl;
    if (destination) {
      const remote = new URL(destination);
      if (remote.protocol !== "https:" || remote.username || remote.password || remote.search || remote.hash) throw new BridgeError("Invalid pinned Git remote.");
    }
    if (new Set(project.sessions.map(({ id }) => id)).size !== project.sessions.length) {
      throw new BridgeError("Duplicate shared session.");
    }
  }
  return config.data;
}

export async function projects() {
  return (await configuration()).projects;
}

export async function gitExecutable() {
  const explicit = process.env.CODEX_BRIDGE_GIT || (await configuration()).gitExecutable;
  if (explicit && !isAbsolute(explicit)) throw new BridgeError("Invalid Git path.");
  return explicit || (process.platform === "win32" ? "git.exe" : "git");
}

export async function pickProject(id: string, files: string[], write = false) {
  const project = (await projects()).find((item) => item.id === id);
  if (!project) throw new BridgeError("Unknown or disabled project id.");
  if (write && !project.allowTasks) throw new BridgeError("Changes are disabled for this project.");
  if (files.some((file) => !allowsFile(project, file, write)) || new Set(files.map(folded)).size !== files.length) {
    throw new BridgeError("Select distinct files from get_project_context.");
  }
  const root = await checkedRoot(project.root);
  return { ...project, root };
}

const omittedScope = /(?:^|\/)(?:node_modules|dist|build|coverage|archive[sd]?|backup[s]?|fixtures|test-results|uploads?|exports?|secrets?|credentials?|archives?|private|personal(?:-data)?|diary|dumps?|vendor)(?:\/|$)/i;
const privateBasename = /(?:^|\/)[^/]*(?:backup|dump|archive|secret|credential|password|private|diary|personal-data|training-export|training-data|account-data)[^/]*$/i;
const sourceSuffix = /\.(?:md|txt|tsx?|[cm]?jsx?|css|scss|html|ya?ml|toml|jsonc|java|kt|kts|xml|py|ps1|bat|sh|svg|webmanifest)$/i;
const ordinaryProjectText = /\.(?:[cm]?[jt]sx?|css|scss|html|md|txt|jsonc?|toml|xml|ya?ml|java|kt|kts|gradle|properties|py|sh|ps1|bat|cmd|svg|webmanifest|csv)$/i;
const ordinaryProjectName = /(?:^|\/)(?:Dockerfile|Makefile|LICENSE|README|gradlew)$/i;
const privateProjectFile = /(?:^|\/)(?:training-data|keystores?|signing|auth(?:orization)?|\.git)(?:\/|$)|(?:^|\/)(?:local|keystore|signing|release)\.properties$/i;

export function allowsTaskDirectory(project: Project, path: string) {
  return !isArchivedPath(project, safePath(path)) && !omittedScope.test(path) && !privateProjectFile.test(path) && !privateBasename.test(path);
}

export function approvedTaskFixtures(project: Project) {
  return project.files.filter(path => /(?:^|\/)fixtures\//i.test(path) && /\.json$/i.test(path) &&
    !isArchivedPath(project,path) &&
    allowsTaskDirectory(project,path.replace(/(^|\/)fixtures(?=\/)/gi,"$1synthetic-fixtures")));
}

export function freedomMediaPath(project: Project, path: string) {
  return !!project.freedomMode && /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf)$/i.test(safePath(path)) &&
    !isArchivedPath(project, path) && !omittedScope.test(path) && !privateBasename.test(path) && !privateProjectFile.test(path);
}

export function structuralTextCandidate(path: string) {
  return !privateProjectFile.test(path) && !/(?:^|\/)(?:private|personal(?:-data)?|exports?|dumps?|diary|build|dist|artifacts|uploads?|archives?)(?:\/|$)/i.test(path) &&
    (/\.(?:kt|kts|java|tsx?|[cm]?jsx?|css|scss|svg|xml|md|gradle)$/i.test(path) || /(?:^|\/)\.gitignore$/.test(path));
}

export function isArchivedPath(project: Project, path: string) {
  const key = folded(path);
  return project.archivedPaths.some(archived => key === folded(archived) || key.startsWith(folded(archived) + "/"));
}

export function withinReadableScope(project: Project, path: string) {
  return !isArchivedPath(project, path) && !omittedScope.test(path) && project.readRoots.some((root) => path === root || path.startsWith(root + "/"));
}

export function allowsFile(project: Project, path: string, write = false) {
  safePath(path);
  if (isArchivedPath(project, path)) return false;
  const sensitive = path.startsWith(".github/") || /(?:^|\/)\.(?:gitattributes|gitignore|editorconfig|rgignore)$/.test(path);
  if (write && (sensitive || project.readOnlyFiles.some((file) => folded(file) === folded(path)))) return false;
  if (!write && project.readOnlyFiles.includes(path)) return true;
  return project.files.includes(path)
    || ((project.trustedDeveloper || project.freedomMode) && (ordinaryProjectText.test(path) || ordinaryProjectName.test(path)) && !omittedScope.test(path)
      && !privateBasename.test(path) && !privateProjectFile.test(path))
    || (withinReadableScope(project, path) && sourceSuffix.test(path) && !privateBasename.test(path));
}

export async function workspaceExportRoot() {
  const config = await configuration();
  if (!config.workspaceExportDirectory) throw new BridgeError("The owner has not configured a local export directory.");
  const root = await checkedRoot(config.workspaceExportDirectory);
  for (const project of config.projects) {
    if (!isAbsolute(root) || !isAbsolute(project.root)) throw new BridgeError("Invalid project or export root.");
    const path = relative(project.root, root);
    if (!path || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep))) {
      throw new BridgeError("Workspace exports must be outside all project directories.");
    }
  }
  return root;
}

export async function checkedDirectory(root: string, relative: string) {
  const absolute = join(root, safePath(relative));
  if (!(await lstat(absolute)).isDirectory() || !samePath(await realpath(absolute), absolute)) {
    throw new BridgeError("Linked or invalid directories are unavailable.");
  }
  return absolute;
}

export async function checkedRoot(input: string) {
  const root = resolve(input);
  const physical = await realpath(root);
  if (root === parse(root).root || folded(root) !== folded(physical) || !(await lstat(root)).isDirectory()) {
    throw new BridgeError("Project or workspace root must be a real non-root directory.");
  }
  return root;
}

export async function readText(root: string, relative: string, limit = fileLimit): Promise<string> {
  const parts = safePath(relative).split("/");
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || folded(await realpath(path)) !== folded(path)) {
      throw new ContentPolicyError({ code: "unsafe_file", rule: "linked_path", path: relative });
    }
  }
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1)
    throw new ContentPolicyError({ code: "unsafe_file", rule: "unlinked_regular_file", path: relative });
  if (before.size > limit) throw new ContentPolicyError({ code: "file_too_large", rule: "max_utf8_bytes", path: relative });
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev || opened.size !== before.size || opened.size > limit
      || folded(await realpath(path)) !== folded(path)) throw new BridgeError("File changed during access.");
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const final = await handle.stat();
    if (length !== opened.size || final.mtimeMs !== opened.mtimeMs || final.size !== opened.size || final.nlink !== 1)
      throw new BridgeError("File changed during access.");
    if (length > limit) throw new ContentPolicyError({ code: "file_too_large", rule: "max_utf8_bytes", path: relative });
    if (buffer.subarray(0, length).includes(0)) throw new ContentPolicyError({ code: "binary_file", rule: "nul_byte", path: relative });
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)); }
    catch { throw new ContentPolicyError({ code: "invalid_utf8", rule: "strict_utf8_decode", path: relative }); }
  } finally {
    await handle.close();
  }
}

export async function readFiles(project: Project, files: string[], limit: number, rejectSecrets = false) {
  let size = 0;
  const output = new Map<string, string>();
  for (const path of files) {
    const text = await readText(project.root, path, projectFileLimit(project));
    size += Buffer.byteLength(text);
    if (size > limit) throw new BridgeError("Selected files exceed the combined size limit.");
    if (rejectSecrets) requireSafeText(text, path, projectFileLimit(project), project);
    const safe = redact(text, path, project.reviewedContent[path]);
    output.set(path, safe);
  }
  return output;
}

export async function writeFiles(root: string, files: ReadonlyMap<string, string | Uint8Array>) {
  await mkdir(root, { mode: 0o700 });
  for (const [path, text] of files) {
    const destination = join(root, safePath(path));
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, text, { flag: "wx", mode: 0o600 });
  }
}
