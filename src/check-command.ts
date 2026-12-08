import type { Grants } from "./direct-development.js";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, realpath, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { AppServer } from "./app-server.js";
import { androidRuntime, runAndroid, type AndroidRuntime } from "./android-check.js";
import { env, restrictedSettings, windows } from "./codex.js";
import { BridgeError, checkedRoot, configuration, samePath, type Project } from "./projects.js";

export const recipes = ["typecheck", "unit-tests", "web-build", "android-debug-build", "android-unit-tests"] as const;
type Recipe = typeof recipes[number];
export type NativeExecutor = { kind: "app-server"; executable: string; checksum: string;
  web?: { dependencies?: string; lockfileSha256?: string }; android?: AndroidRuntime };
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function commandExecutor(project: Project, recipe: string): Promise<NativeExecutor | null> {
  if (!windows || !recipes.some((candidate) => candidate === recipe)) return null;
  const global = (await configuration()).buildRunner?.appServer;
  if (!global) return null;
  const isAndroid = recipe.startsWith("android-");
  const android = isAndroid && project.buildRunner?.android ? await androidRuntime(project.buildRunner.android, recipe) : undefined;
  if (isAndroid && !android) return null;
  const needsWeb = !android || android.mode === "capacitor";
  const local = needsWeb ? project.buildRunner?.appServer : undefined;
  if (needsWeb && !local && !project.buildRunner?.dependencyCache?.windowsNpm) return null;
  const stat = await lstat(global.executable).catch(() => null);
  if (!stat?.isFile() || stat.size > 512 * 1024 * 1024 || stat.isSymbolicLink() || !samePath(await realpath(global.executable), global.executable) ||
      digest(await readFile(global.executable)) !== global.checksum) {
    throw new BridgeError("The registered App Server executable is missing or its checksum changed.");
  }
  const web = needsWeb ? local ? {
    ...local, dependencies: project.buildRunner?.dependencyCache ? local.dependencies : await checkedRoot(local.dependencies),
  } : {} : undefined;
  return { kind: "app-server", ...global, web, android };
}

export async function prepareCommandCheck(executor: NativeExecutor, source: string, lockfile: Buffer | undefined, cancelled: () => boolean,
  provisioned?: string) {
  const web = executor.web;
  if (!web) return;
  if (!provisioned && (!lockfile || digest(lockfile) !== web.lockfileSha256)) {
    throw new BridgeError("The captured web lockfile differs from the locally provisioned dependencies.");
  }
  let entries = 0;
  let bytes = 0;
  const destination = join(source, "web", "node_modules");
  await mkdir(destination);
  const available = provisioned ?? web.dependencies;
  if (!available) throw new BridgeError("NPM_DEPENDENCIES_UNAVAILABLE: no Windows dependency directory is configured.");
  const dependencyRoot = await checkedRoot(available);
  const names = (await readdir(dependencyRoot)).filter(name => !name.startsWith("."));
  const options = {
    recursive: true, force: false, errorOnExist: true,
    filter: async (entry: string) => {
      if (cancelled()) throw new BridgeError("Check cancelled while preparing dependencies.");
      if (entry !== dependencyRoot && basename(entry).startsWith(".")) return false;
      const stat = await lstat(entry);
      if ((!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink !== 1) || stat.isSymbolicLink() ||
          !samePath(await realpath(entry), entry) || ++entries > 70_000 ||
          (!stat.isDirectory() && (bytes += stat.size) > 750 * 1024 * 1024)) {
        throw new BridgeError("The offline dependency cache contains a linked path or exceeds its limits.");
      }
      return true;
    },
  };
  for (let index = 0; index < names.length; index += 8) {
    const results = await Promise.allSettled(names.slice(index, index + 8)
      .map(name => cp(join(dependencyRoot, name), join(destination, name), options)));
    const failure = results.find(item => item.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
  if (executor.android?.mode === "capacitor") {
    const bin = join(source, "web", "node_modules", ".bin");
    await mkdir(bin);
    for (const [command, entry] of [["tsc", "typescript\\bin\\tsc"], ["vite", "vite\\bin\\vite.js"]]) {
      await writeFile(join(bin, command + ".cmd"), '@node "%~dp0..\\' + entry + '" %*\r\n', { flag: "wx" });
    }
  }
}

// Archive within the same isolation boundary. System tar asks for information about C:\ outside it.
const archiveWeb = [
  'import { readdir, readFile, writeFile } from "node:fs/promises";',
  'import { zipSync } from "fflate";',
  'const files = Object.create(null);',
  'let bytes = 0, count = 0;',
  'async function visit(directory = "") {',
  '  for (const entry of await readdir("dist/" + directory, { withFileTypes: true })) {',
  '    if (++count > 5000) throw new Error("Too many build outputs.");',
  '    const name = directory + entry.name;',
  '    if (entry.isDirectory()) { await visit(name + "/"); continue; }',
  '    if (!entry.isFile()) throw new Error("Unexpected build output type.");',
  '    files[name] = await readFile("dist/" + name);',
  '    if ((bytes += files[name].length) > 90 * 1024 * 1024) throw new Error("Build outputs exceed archive limit.");',
  '  }',
  '}',
  'await visit();',
  'if (!files["index.html"]) throw new Error("Missing web entry point.");',
  'await writeFile("bridge-web.zip", zipSync(files), { flag: "wx" });',
].join("\n");

const liveTypechecker = [
  'const path = require("node:path");',
  'const ts = require("./node_modules/typescript");',
  'const cwd = process.cwd();',
  'const paths = JSON.parse(process.argv[1]).map(file => path.resolve(cwd, file));',
  'const key = (file) => path.resolve(cwd, file).toLowerCase();',
  'const tree = new Map();',
  'for (const file of paths) {',
  '  let child = file;',
  '  for (let dir = path.dirname(child); dir.length >= cwd.length; dir = path.dirname(child)) {',
  '    const entry = tree.get(key(dir)) || { files: new Set(), directories: new Set() };',
  '    (child === file ? entry.files : entry.directories).add(path.basename(child));',
  '    tree.set(key(dir), entry); child = dir;',
  '    if (key(dir) === key(cwd) || path.dirname(dir) === dir) break;',
  '  }',
  '}',
  'const report = diagnostics => {',
  '  if (!diagnostics.length) return;',
  '  process.stderr.write(ts.formatDiagnostics(diagnostics, { getCurrentDirectory: () => cwd, getCanonicalFileName: x => x, getNewLine: () => "\\n" }));',
  '  if (diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) process.exitCode = 2;',
  '};',
  'const cfg = ts.readConfigFile("tsconfig.json", ts.sys.readFile);',
  'if (cfg.error) { report([cfg.error]); process.exit(); }',
  'const parsed = ts.parseJsonConfigFileContent(cfg.config, { ...ts.sys, readDirectory: (root, extensions, excludes, includes, depth) =>',
  '  ts.matchFiles(root, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, cwd, depth, dir => {',
  '    const entry = tree.get(key(dir));',
  '    return entry ? { files: [...entry.files], directories: [...entry.directories] } : { files: [], directories: [] };',
  '  }, x => x) }, cwd, { noEmit: true }, "tsconfig.json");',
  'report(parsed.errors);',
  'if (process.exitCode) process.exit();',
  'const host = ts.createCompilerHost(parsed.options);',
  'const directoryExists = host.directoryExists;',
  'host.directoryExists = dir => tree.has(key(dir)) || Boolean(directoryExists?.(dir));',
  'report(ts.getPreEmitDiagnostics(ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, projectReferences: parsed.projectReferences, host })));',
].join("\n");

const delta = z.object({
  processId: z.string(), stream: z.enum(["stdout", "stderr"]), deltaBase64: z.string(), capReached: z.boolean(),
});
type Stream = z.infer<typeof delta>["stream"];

export async function runCommandCheck(executor: NativeExecutor, recipe: Recipe, source: string, home: string,
  timeoutMs: number, capacity: number, cancelled: () => boolean,
  live?: (out: Buffer, err: Buffer, truncated: boolean) => void, onReady?: () => void, direct?: {grants: Grants; inputs: string[]}) {
  const android = executor.android;
  const cwd = await checkedRoot(android ? source : join(source, "web"));
  const webCwd = join(source, "web");
  if (!direct && (recipe === "web-build" || android?.mode === "capacitor") && !(await readdir(webCwd)).some(name => /^(?:postcss\.config\.|\.postcssrc)/i.test(name))) {
    const pkg = z.object({ postcss: z.unknown().optional() }).parse(JSON.parse(await readFile(join(webCwd, "package.json"), "utf8")));
    // Keep PostCSS discovery inside the captured project when it has no explicit configuration.
    if (pkg.postcss === undefined) await writeFile(join(webCwd, "postcss.config.cjs"), "module.exports = {};\n", { flag: "wx" });
  }
  await mkdir(home, { mode: 0o700 });
  const quote = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
  const readRoots = new Set([dirname(process.execPath), ...(android
    ? [android.sdk, android.cache, android.jdk, android.gradle, dirname(android.powershell),
      ...(android.capacitorWrapper ? [android.capacitorWrapper] : []), ...(android.npmRoot ? [android.npmRoot] : [])]
    : [])]);
  const filesystem = '{":minimal"="read",' + quote(source) + '="write",' +
    [...readRoots].map(path => quote(path) + '="read"').join(",") + '}';
  const settings = restrictedSettings(source, !direct, direct ? [...new Set([dirname(process.execPath), ...direct.grants.read])] : undefined, [], direct?.grants.deny);
  if (!direct) settings[settings.findIndex((setting) => setting.startsWith("permissions.bridge.filesystem="))] = "permissions.bridge.filesystem=" + filesystem;
  const controller = new AbortController();
  const server = new AppServer(cwd, true, controller.signal, { ...executor, home, settings });
  const output: Record<Stream, Buffer[]> = { stdout: [], stderr: [] };
  const length: Record<Stream, number> = { stdout: 0, stderr: 0 };
  const deadline = Date.now() + timeoutMs;
  let active: string | undefined;
  let terminateAt: number | undefined;
  let stopped: "cancelled" | "timed_out" | undefined;
  let truncated = false;
  let code: number | null = null;
  let closed = false;
  let failure: string | undefined;
  let dirty = false;
  const timer = setInterval(() => {
    if (live && dirty) {
      dirty = false;
      live(Buffer.concat(output.stdout), Buffer.concat(output.stderr), truncated);
    }
    if (terminateAt !== undefined && Date.now() >= terminateAt) controller.abort();
    if (stopped) return;
    if (cancelled()) stopped = "cancelled";
    else if (Date.now() >= deadline) stopped = "timed_out";
    if (!stopped) return;
    if (!active) controller.abort();
    else {
      terminateAt = Date.now() + 2500;
      void server.request("command/exec/terminate", { processId: active }).catch(() => {});
    }
  }, 100);
  server.onNotification = (method, params) => {
    if (method !== "command/exec/outputDelta") return;
    const parsed = delta.safeParse(params);
    if (!parsed.success || parsed.data.processId !== active) return;
    const { capReached, deltaBase64, stream } = parsed.data;
    dirty = true;
    const bytes = Buffer.from(deltaBase64, "base64");
    const room = capacity - length[stream];
    truncated ||= capReached || bytes.length > room;
    if (room <= 0) return;
    const chunk = bytes.subarray(0, room);
    output[stream].push(chunk);
    length[stream] += chunk.length;
  };
  const node = process.execPath;
  const inputs = direct && JSON.stringify(direct.inputs.filter(file=>file.startsWith("web/")).map(file=>file.slice(4)));
  if (inputs && inputs.length > 18000) throw new BridgeError("Live TypeScript input list exceeds the Windows command argument budget.");
  const typecheck = direct ? [node, "--input-type=commonjs", "-e", liveTypechecker, inputs || "[]"] : [node, "node_modules/typescript/bin/tsc", "--noEmit"];
  const systemRoot = env.SYSTEMROOT || "C:\\Windows";
  const androidCommand = android && [[android.powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(runAndroid, "utf16le").toString("base64")]];
  const commandEnv = { CI: "true", NODE_OPTIONS: "--preserve-symlinks --preserve-symlinks-main",
    PATH: [dirname(node), join(systemRoot, "System32"), ...(android ? [dirname(android.powershell), join(android.jdk, "bin")] : [])].join(";"),
    ...(android && { JAVA_HOME: android.jdk, ANDROID_HOME: android.sdk, GRADLE_RO_DEP_CACHE: android.cache,
      BRIDGE_GRADLE: android.gradle, BRIDGE_ANDROID_MODE: android.mode, BRIDGE_ANDROID_SOURCE: source,
      BRIDGE_CAPACITOR_WRAPPER: android.capacitorWrapper ?? "", BRIDGE_NPM_ROOT: android.npmRoot ?? "", BRIDGE_ANDROID_RECIPE: recipe }),
  };
  const commands: Record<Recipe, string[][]> = {
    typecheck: [typecheck],
    "unit-tests": [[node, "--disable-warning=ExperimentalWarning", "--test", "--test-reporter=tap", "tests/*.test.ts"]],
    "web-build": [
      typecheck, [node, "node_modules/vite/bin/vite.js", "build"], [node, "scripts/build-offline.mjs"],
      [node, "--input-type=module", "-e", archiveWeb],
    ],
    "android-debug-build": androidCommand ?? [],
    "android-unit-tests": androidCommand ?? [],
  };
  try {
    const startup = setTimeout(() => controller.abort(), Math.min(12_000, timeoutMs));
    try {
      await server.initialize(false);
      const readiness = await server.request("windowsSandbox/readiness", {});
      if (!z.object({ status: z.literal("ready") }).safeParse(readiness).success) {
        throw new BridgeError("The Codex Windows isolation engine is unavailable.");
      }
    } finally { clearTimeout(startup); }
    onReady?.();
    for (const command of commands[recipe]) {
      if (stopped || cancelled()) { stopped ??= "cancelled"; break; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) { stopped = "timed_out"; break; }
      active = randomUUID();
      const response = await server.request("command/exec", {
        command, cwd, processId: active, streamStdoutStderr: true, ...(Number.isFinite(remaining) ? { timeoutMs: remaining } : { disableTimeout: true }), outputBytesCap: capacity,
        env: commandEnv,
      });
      active = undefined;
      code = z.object({ exitCode: z.number().int() }).parse(response).exitCode;
      if (Date.now() >= deadline && code === 124) stopped ??= "timed_out";
      if (code !== 0 || stopped) break;
    }
  } catch (error) {
    if (!stopped) failure = error instanceof BridgeError ? error.message : "App Server returned an invalid execution result.";
  } finally {
    clearInterval(timer);
    closed = (await server.close(Boolean(stopped || failure))).confirmed;
  }
  return { stdout: Buffer.concat(output.stdout), stderr: Buffer.concat(output.stderr), code, stopped, truncated, failure, closed };
}
