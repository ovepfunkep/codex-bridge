import { readExactFile } from "./structural-files.js";
import type { Grants } from "./direct-development.js";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, realpath, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { AppServer } from "./app-server.js";
import { windowsJobAddonDigest } from "./supervised-process.js";
import { androidRuntime, runAndroid, type AndroidRuntime } from "./android-check.js";
import { env, restrictedSettings, windows } from "./codex.js";
import { cam05Recipes, isCam05Recipe, literalNativeRoot, planCam05, verifyCam05Kit, type Cam05Recipe } from "./native-source.js";
import { BridgeError, checkedRoot, configuration, samePath, type Project } from "./projects.js";

export const recipes = ["typecheck", "unit-tests", "web-build", "android-debug-build", "android-unit-tests", "bridge-build", "bridge-tests-core", "bridge-tests",
  ...cam05Recipes] as const;
type Recipe = typeof recipes[number];
type Cam05Registration = NonNullable<NonNullable<Project["buildRunner"]>["cam05"]>[typeof cam05Recipes[number]];
export type NativeExecutor = { kind: "app-server"; executable: string; checksum: string;
  web?: { dependencies?: string; lockfileSha256?: string }; android?: AndroidRuntime; bridge?: true;
  cam05?: Cam05Registration;
  bridgeAddonSha256?: string;
  windowsJobFixture?: { pin: { executable: string; checksum: string }; addonSha256: string };
  bridgeTestTools?: NonNullable<Project["buildRunner"]>["bridgeTestTools"] };
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const systemRoot = env.SYSTEMROOT || "C:\\Windows";

export async function checkCam05Kit(recipe: Cam05Recipe, kit: NonNullable<Cam05Registration>, source: string, cancelled: () => boolean) {
  try { await verifyCam05Kit(recipe, kit, source, systemRoot, AbortSignal.timeout(180_000), cancelled); }
  catch { throw new BridgeError("CAM05_KIT_INVALID: prepared toolchain or OpenCV tree is missing, changed or outside its fixed layout."); }
}

function bridgeTestTools(source: string) {
  const kit = join(source, "node_modules", "bridge-test-tools");
  return {
    CODEX_BRIDGE_GIT: join(kit, "mingit", "cmd", "git.exe"),
    CODEX_BRIDGE_FIXTURE_CLI: join(kit, "fake-codex.exe"),
    CODEX_BRIDGE_TEST_CHECK_ENGINE: join(kit, "fake-check-engine.exe"),
  };
}

export async function commandExecutor(project: Project, recipe: string, signal?: AbortSignal): Promise<NativeExecutor | null> {
  if (!windows || !recipes.some((candidate) => candidate === recipe)) return null;
  const owner = await configuration();
  const global = owner.buildRunner?.appServer;
  if (!global) return null;
  const native = isCam05Recipe(recipe);
  const cam05 = native ? project.buildRunner?.cam05?.[recipe] : undefined;
  if (native && (!cam05 || !project.trustedDeveloper || project.id !== "fableshot" || process.arch !== "x64")) return null;
  const isAndroid = recipe.startsWith("android-");
  const bridge = recipe.startsWith("bridge-");
  const android = isAndroid && project.buildRunner?.android ? await androidRuntime(project.buildRunner.android, recipe) : undefined;
  if (isAndroid && !android) return null;
  const needsWeb = !native && (!android || android.mode === "capacitor");
  const local = needsWeb ? project.buildRunner?.appServer : undefined;
  if (bridge && (!project.trustedDeveloper || !local)) return null;
  if (recipe === "bridge-tests" && !project.buildRunner?.bridgeTestTools)
    throw new BridgeError("BRIDGE_TEST_TOOL_UNAVAILABLE: register the three bridgeTestTools checksums for this project.");
  if (needsWeb && !local && !project.buildRunner?.dependencyCache?.windowsNpm) return null;
  const stat = await lstat(global.executable).catch(() => null);
  if (!stat?.isFile() || stat.size > 512 * 1024 * 1024 || stat.isSymbolicLink() || !samePath(await realpath(global.executable), global.executable) ||
      digest(await readFile(global.executable, { signal })) !== global.checksum) {
    throw new BridgeError("The registered App Server executable is missing or its checksum changed.");
  }
  const web = needsWeb ? local ? {
    ...local, dependencies: project.buildRunner?.dependencyCache ? local.dependencies : await checkedRoot(local.dependencies),
  } : {} : undefined;
  const pin = bridge ? owner.windowsJobSupervisor : undefined;
  const addonSha256 = windowsJobAddonDigest();
  if (pin && !/^[a-f0-9]{64}$/.test(addonSha256))
    throw new BridgeError("BRIDGE_BUILD_ADDON_UNPINNED: use a host bundle built with the approved Windows Job adapter.");
  return { kind: "app-server", ...global, web, android, ...(cam05 && { cam05 }), ...(bridge && {bridge:true as const}),
    ...(pin && {bridgeAddonSha256:addonSha256}),
    ...(pin && recipe === "bridge-tests" && {windowsJobFixture:{pin,addonSha256}}),
    ...(recipe === "bridge-tests" && {bridgeTestTools:project.buildRunner?.bridgeTestTools}) };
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
  const destination = executor.bridge ? join(source,"node_modules") : join(source, "web", "node_modules");
  await mkdir(destination);
  const available = provisioned ?? web.dependencies;
  if (!available) throw new BridgeError("NPM_DEPENDENCIES_UNAVAILABLE: no Windows dependency directory is configured.");
  const dependencyRoot = await checkedRoot(available);
  const names = (await readdir(dependencyRoot)).filter(name => !name.startsWith(".") &&
    (name.toLowerCase() !== "bridge-test-tools" || executor.bridgeTestTools));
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
  if (executor.bridgeTestTools) {
    const tools = bridgeTestTools(source);
    const pins = executor.bridgeTestTools;
    for (const [name, path, checksum] of [
      ["Git",tools.CODEX_BRIDGE_GIT,pins.git], ["fixture CLI",tools.CODEX_BRIDGE_FIXTURE_CLI,pins.fixtureCli],
      ["fixture engine",tools.CODEX_BRIDGE_TEST_CHECK_ENGINE,pins.fixtureEngine],
    ]) {
      const stat = await lstat(path).catch(() => null);
      if (!stat?.isFile() || stat.size > 64 * 1024 * 1024 || stat.nlink !== 1 || !samePath(await realpath(path), path) ||
          digest(await readFile(path)) !== checksum)
        throw new BridgeError("BRIDGE_TEST_TOOL_UNAVAILABLE: verify " + name + " in the registered offline bridge-test-tools seed.");
    }
  }
  if (executor.bridgeAddonSha256) {
    const name = "windows-job-host.node";
    const sourceDirectory = await checkedRoot(join(dependencyRoot, "bridge-test-tools"));
    const data = await readExactFile(sourceDirectory, name, 64 * 1024 * 1024);
    if (digest(data) !== executor.bridgeAddonSha256)
      throw new BridgeError("BRIDGE_BUILD_ADDON_MISMATCH: verify the registered offline Windows Job adapter.");
    const target = join(destination, "bridge-test-tools");
    if (!executor.bridgeTestTools) {
      await mkdir(target);
      await writeFile(join(target, name), data, {flag:"wx"});
    } else if (digest(await readExactFile(target, name, 64 * 1024 * 1024)) !== executor.bridgeAddonSha256) {
      throw new BridgeError("BRIDGE_BUILD_ADDON_MISMATCH: the copied Windows Job adapter differs from its pin.");
    }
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
  live?: (out: Buffer, err: Buffer, truncated: boolean) => void, onReady?: () => void, direct?: {grants: Grants; inputs: string[]},
  taskCheck = false, sdk: readonly { path: string; variable: string }[] = [], onLaunch?: () => void,
  nativeRequest?: { checkId: string; development: boolean; validate: () => Promise<void> }) {
  const android = executor.android;
  const cwd = await checkedRoot(android || executor.bridge || executor.cam05 ? source : join(source, "web"));
  const webCwd = join(source, "web");
  const bridgeTemp = join(source, "bridge-runtime", "temp");
  const testTools = bridgeTestTools(source);
  if (executor.bridge) await mkdir(bridgeTemp, { recursive: true });
  if (!direct && (recipe === "web-build" || android?.mode === "capacitor") && !(await readdir(webCwd)).some(name => /^(?:postcss\.config\.|\.postcssrc)/i.test(name))) {
    const pkg = z.object({ postcss: z.unknown().optional() }).parse(JSON.parse(await readFile(join(webCwd, "package.json"), "utf8")));
    // Keep PostCSS discovery inside the captured project when it has no explicit configuration.
    if (pkg.postcss === undefined) await writeFile(join(webCwd, "postcss.config.cjs"), "module.exports = {};\n", { flag: "wx" });
  }
  const kit = executor.cam05;
  const nativePlan = isCam05Recipe(recipe) && kit ? planCam05(recipe, kit, source, systemRoot,
    nativeRequest?.development ? kit.development?.files : undefined) : undefined;
  if (isCam05Recipe(recipe)) {
    if (!nativePlan || !kit || !nativeRequest || direct || taskCheck || sdk.length || !literalNativeRoot(source)) {
      throw new BridgeError("CAM05_ISOLATION_REQUIRED: use the registered isolated checkout and prepared SDK only.");
    }
    const dev = kit.development;
    if (nativeRequest.development !== (dev?.checkId === nativeRequest.checkId))
      throw new BridgeError("CAM05_POLICY_CHANGED: requested native check no longer matches its registration.");
    await checkCam05Kit(recipe, kit, source, cancelled);
    if (cancelled()) throw new BridgeError("CAM-05 check cancelled before execution.");
    await mkdir(nativePlan.result, { recursive: true });
    await mkdir(nativePlan.temp);
    await writeFile(nativePlan.versionCheck,
      'if(NOT CMAKE_VERSION STREQUAL "' + kit.cmakeVersion + '")\nmessage(FATAL_ERROR "CAM-05 CMake version differs from pin")\nendif()\n',
      { flag: "wx" });
  }
  await mkdir(home, { mode: 0o700 });
  const readRoots = new Set(kit ? [kit.toolchain.root, kit.openCv.root] : [dirname(process.execPath), ...sdk.map(input => input.path), ...(android
    ? [android.sdk, android.cache, android.jdk, android.gradle, dirname(android.powershell),
      ...(android.capacitorWrapper ? [android.capacitorWrapper] : []), ...(android.npmRoot ? [android.npmRoot] : [])]
    : [])]);
  const settings = nativeRequest?.development && nativePlan
    ? restrictedSettings(source, false, [source, ...readRoots], [nativePlan.temp, nativePlan.result])
    : restrictedSettings(source, !direct, direct ? [...new Set([dirname(process.execPath), ...direct.grants.read])] : undefined, [], direct?.grants.deny);
  if (!direct && !nativeRequest?.development) {
    const quote = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
    const filesystem = '{":minimal"="read",' + quote(source) + '="write",' +
      [...readRoots].map(path => quote(path) + '="read"').join(",") + '}';
    settings[settings.findIndex(setting => setting.startsWith("permissions.bridge.filesystem="))] = "permissions.bridge.filesystem=" + filesystem;
  }
  const controller = new AbortController();
  await nativeRequest?.validate();
  onLaunch?.();
  const server = await AppServer.launch(cwd, true, controller.signal, { ...executor, home, settings });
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
  const typecheck = direct ? [node, "--input-type=commonjs", "-e", liveTypechecker, inputs || "[]"]
    : [node, "node_modules/typescript/bin/tsc", "--noEmit", ...(executor.bridge || taskCheck ? ["--project", "tsconfig.json"] : []), ...(taskCheck
      ? ["--noCheck", "false", "--incremental", "--tsBuildInfoFile", join("node_modules", randomUUID() + ".tsbuildinfo")]
      : [])];
  const androidCommand = android && [[android.powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(runAndroid, "utf16le").toString("base64")]];
  const nativeFixture = executor.windowsJobFixture;
  const commandEnv = { CI: "true", NODE_OPTIONS: "--preserve-symlinks --preserve-symlinks-main",
    ...Object.fromEntries(sdk.map(({ variable, path }) => [variable, path])),
    ...(executor.bridge && {TEMP:bridgeTemp,TMP:bridgeTemp,HOME:bridgeTemp,USERPROFILE:bridgeTemp,XDG_CACHE_HOME:bridgeTemp,
      CODEX_BRIDGE_STATE:join(bridgeTemp,"test-state"), CODEX_BRIDGE_CONFIG:join(bridgeTemp,"projects.json"),
      CODEX_BRIDGE_CLI:"", CODEX_BRIDGE_TEST_CLI:""}),
    ...(recipe === "bridge-tests" && { ...testTools, BRIDGE_TEST_REQUIRE_FIXTURES: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL", GIT_TERMINAL_PROMPT: "0" }),
    ...(nativeFixture && { BRIDGE_TEST_NATIVE_JOB_PIN:JSON.stringify(nativeFixture.pin) }),
    ...(executor.bridgeAddonSha256 && { CODEX_BRIDGE_PINNED_JOB_ADDON:join(source,"node_modules","bridge-test-tools","windows-job-host.node"),
      CODEX_BRIDGE_PINNED_JOB_ADDON_EXPECTED:executor.bridgeAddonSha256 }),
    PATH: [dirname(node), join(systemRoot, "System32"), ...(recipe === "bridge-tests" ? [dirname(testTools.CODEX_BRIDGE_GIT)] : []),
      ...(android ? [dirname(android.powershell), join(android.jdk, "bin")] : [])].join(";"),
    ...(android && { JAVA_HOME: android.jdk, ANDROID_HOME: android.sdk, GRADLE_RO_DEP_CACHE: android.cache,
      BRIDGE_GRADLE: android.gradle, BRIDGE_ANDROID_MODE: android.mode, BRIDGE_ANDROID_SOURCE: source,
      BRIDGE_CAPACITOR_WRAPPER: android.capacitorWrapper ?? "", BRIDGE_NPM_ROOT: android.npmRoot ?? "", BRIDGE_ANDROID_RECIPE: recipe }),
  };
  const bridgeBuild = [node, "checks/build-bridge.mjs"];
  const commands: Record<Recipe, string[][]> = {
    typecheck: [typecheck],
    "unit-tests": [[node, "--disable-warning=ExperimentalWarning", "--test", "--test-reporter=tap", "tests/*.test.ts"]],
    "web-build": [
      typecheck, [node, "node_modules/vite/bin/vite.js", "build"], [node, "scripts/build-offline.mjs"],
      [node, "--input-type=module", "-e", archiveWeb],
    ],
    "android-debug-build": androidCommand ?? [],
    "android-unit-tests": androidCommand ?? [],
    "cam05-windows-x64": nativePlan?.commands ?? [],
    "cam05-android-arm64": nativePlan?.commands ?? [],
    "bridge-build": [typecheck, [...bridgeBuild, "--artifact"]],
    "bridge-tests-core": [typecheck, bridgeBuild, [node, "--test", "--test-reporter=tap", "test/browser-preview.test.mjs",
      "test/dependency-cache.test.mjs", "test/registered-check.test.mjs", "test/publication.test.mjs",
      "test/completion-outbox.test.mjs", "test/completion-store.test.mjs", "test/completion-journal.test.mjs"]],
    "bridge-tests": [[testTools.CODEX_BRIDGE_GIT, "--version"], typecheck, bridgeBuild,
      [node, "--test", "--test-reporter=tap", "test/stdio.test.mjs", "test/browser-preview.test.mjs",
        "test/dependency-cache.test.mjs", "test/task-preflight.test.mjs", "test/registered-check.test.mjs", "test/publication.test.mjs",
        "test/completion-outbox.test.mjs", "test/completion-store.test.mjs", "test/completion-journal.test.mjs"]],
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
        env: nativePlan?.env ?? commandEnv,
      });
      code = z.object({ exitCode: z.number().int() }).parse(response).exitCode;
      active = undefined;
      if (Date.now() >= deadline && code === 124) stopped ??= "timed_out";
      if (code !== 0 || stopped) break;
    }
  } catch (error) {
    if (!stopped) failure = error instanceof BridgeError ? error.message : "App Server returned an invalid execution result.";
  } finally {
    clearInterval(timer);
    closed = (await server.close(Boolean(stopped || failure), () => active === undefined)).confirmed;
  }
  return { stdout: Buffer.concat(output.stdout), stderr: Buffer.concat(output.stderr), code, stopped, truncated, failure, closed };
}
