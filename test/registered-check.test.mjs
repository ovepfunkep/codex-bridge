import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { releaseWorkflowPolicy, releaseWorkflowSnapshot, releaseWorkflowReceiptMatches } from "../src/release-workflow-policy.ts";

test("release workflow uses current committed digest without static pin or branch protection", () => {
  const sha = "a".repeat(64), changed = "b".repeat(64), file = "sign.yml";
  const legacy = releaseWorkflowPolicy.parse({ file, sha256: sha });
  const current = releaseWorkflowPolicy.parse({ file });
  assert.equal(releaseWorkflowPolicy.safeParse({ file: "../sign.yml" }).success, false);
  assert.deepEqual(releaseWorkflowSnapshot(legacy, changed), { path: ".github/workflows/sign.yml", workflowSha256: changed });
  assert.deepEqual(releaseWorkflowSnapshot(current, changed), releaseWorkflowSnapshot(legacy, changed));
  assert.throws(() => releaseWorkflowSnapshot(current, ""));
  const old = releaseWorkflowSnapshot(legacy, sha);
  const updated = releaseWorkflowSnapshot(current, changed);
  assert.notDeepEqual(old, updated);
  assert.equal(releaseWorkflowReceiptMatches(legacy, old), true);
  assert.equal(releaseWorkflowReceiptMatches(legacy, updated), true);
  assert.equal(releaseWorkflowReceiptMatches(current, old), true);
  assert.equal(releaseWorkflowReceiptMatches(current, updated), true);
  assert.equal(releaseWorkflowReceiptMatches(current, { ...updated, path: ".github/workflows/other.yml" }), false);
  assert.equal(releaseWorkflowReceiptMatches(current, { ...updated, workflowSha256: "" }), false);
  assert.equal(releaseWorkflowReceiptMatches(undefined, updated), false);
});
import { cam05DevelopmentHash, cam05Mode, cam05ObjectCommands, cam05Overlay, validCam05Scope,
  cam05AndroidAbi, cam05Entry, cam05Output, cam05Reference, cam05Source, cam05SourceHash, cam05SourcePath,
  inspectCam05Tree, literalNativeRoot, nativeHash, overlapsNativeRoot, planCam05, verifyCam05Kit } from "../src/native-source.ts";
import { snapshotInputs } from "../checks/snapshot-build.mjs";
import { writeMaintenanceCandidate } from "../checks/build-bridge.mjs";
import { captureTaskCheck, checkpointMatchesCheck, taskCheckMailbox, taskCheckSourceHash } from "../src/task-check.ts";
import {
  bindPrivateReplay, privateReplayBytesMatch, privateReplayReceipt, runSyntheticJvmReplay,
  syntheticJvmHarnessSha256, syntheticJvmScratchName,
} from "../src/jvm-replay.ts";

test("CAM-05 reviewed manifest survives unrelated HEAD changes and strict release remains available", () => {
  const head = "a".repeat(40), other = "b".repeat(40);
  const files = new Map([[cam05Entry, Buffer.from("project(core)")], [cam05Source + "/core.cpp", Buffer.from("int core;")]]);
  const sourceFiles = Object.fromEntries([...files].map(([path, bytes]) => [path, nativeHash(bytes)]));
  const pin = { head, sourceFiles };
  assert.equal(cam05Mode(pin, "release", other, false, null, false), "reviewed");
  assert.ok(cam05SourceHash(sourceFiles, files));
  for (const path of files.keys()) assert.equal(cam05SourceHash(sourceFiles, new Map([...files, [path, Buffer.from("edit")]])), null);
  const strict = { ...pin, requireReviewedHead: true };
  assert.equal(cam05Mode(strict, "release", head, false, null, false), "reviewed");
  assert.throws(() => cam05Mode(strict, "release", other, false, null, false), /strict release/);
  assert.throws(() => cam05Mode(pin, "release", head, true, 1, false), /SOURCE_UNREVIEWED/);
});

test("CAM-05 development requires the exact owner check, isolation and revision even after revocation", () => {
  const head = "a".repeat(40);
  const pin = { head, development: { checkId: "dev", files: [cam05Source + "/core.cpp"] } };
  assert.equal(cam05Mode(pin, "dev", head, true, 0, false), "development");
  assert.equal(cam05Mode(pin, "dev", head, false, null, false), "development");
  assert.equal(cam05Mode(pin, "release", head, false, null, false), "reviewed");
  assert.throws(() => cam05Mode(pin, "dev", head, true, null, false), /REVISION_REQUIRED/);
  assert.throws(() => cam05Mode(pin, "dev", head, false, null, true), /ISOLATION_REQUIRED/);
  assert.throws(() => cam05Mode(undefined, "dev", head, false, null, false), /ISOLATION_REQUIRED/);
  assert.throws(() => cam05Mode({ head }, "dev", head, false, null, false, "development"), /POLICY_CHANGED/);
  assert.throws(() => cam05Mode(pin, "dev", head, false, null, false, "reviewed"), /POLICY_CHANGED/);
});

test("CAM-05 overlays bind the current revision, permissions and exact input bytes", () => {
  const path = cam05Source + "/core.cpp", header = cam05Source + "/core.h";
  const scope = [path, header];
  const workspace = { revision: 3, base: new Map([[path, "old"]]), data: new Map([[path, "new"]]) };
  const overlay = cam05Overlay(scope, 3, workspace, name => name === path);
  assert.deepEqual(overlay.get(path), { base: "old", text: "new" });
  const files = new Map([[path, Buffer.from(overlay.get(path).text)], [header, Buffer.from("header")]]);
  const hash = cam05DevelopmentHash(scope, files);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(cam05DevelopmentHash([header, path], files), hash);
  files.set(path, Buffer.from("old"));
  assert.notEqual(cam05DevelopmentHash(scope, files), hash);
  files.delete(header);
  assert.equal(cam05DevelopmentHash(scope, files), null);
  assert.throws(() => cam05Overlay(scope, 2, workspace, () => true), /REVISION_CHANGED/);
  assert.throws(() => cam05Overlay(scope, 3, workspace, () => false), /SCOPE_DENIED/);
  workspace.data.set(cam05Entry, "edit");
  assert.throws(() => cam05Overlay(scope, 3, workspace, () => true), /SCOPE_DENIED/);
});

test("CAM-05 development confines compile-only commands to bounded exact C/C++ paths", () => {
  const path = cam05Source + "/core.cpp", scope = [path, cam05Reference + "/contract/core.h"];
  assert.ok(validCam05Scope(scope));
  for (const bad of [cam05Entry, "../other.cpp", "outside.cpp", ...["../other.cpp", "core.CPP", "build/code.c",
    "auth/x.h", "private/x.c", "x.cmd", "run.cmake", "x.h:alt.c", "x\\file.c", "@args.cpp"].map(name => cam05Source + "/" + name)]) {
    assert.equal(validCam05Scope([...scope, bad]), false, bad);
  }
  assert.equal(validCam05Scope(Array.from({ length: 129 }, (_, i) => cam05Source + "/" + i + ".cpp")), false);
  for (const windows of [true, false]) {
    const kit = { toolchain: { root: resolve("tool") }, openCv: { root: resolve("opencv") },
      ...(windows ? { windowsSdkVersion: "10.0.26100.0" } : { ndkVersion: "30.0.12345678" }) };
    const source = resolve("snapshot");
    const commands = cam05ObjectCommands(kit, source, scope);
    assert.equal(commands.length, 1);
    const recipe = windows ? "cam05-windows-x64" : "cam05-android-arm64";
    const plan = planCam05(recipe, kit, source, resolve("system"), scope);
    assert.deepEqual(plan.commands, [[join(kit.toolchain.root, "cmake/bin/cmake.exe"), "-P", plan.versionCheck], ...commands]);
    const [command] = commands;
    assert.equal(command[0], join(kit.toolchain.root, windows ? "msvc/bin/Hostx64/x64/cl.exe" :
      "ndk/toolchains/llvm/prebuilt/windows-x86_64/bin/clang.exe"));
    assert.ok(command.includes(windows ? "/c" : "-c"));
    assert.equal(command.at(-1), join(source, path));
    assert.ok(!command.some(arg => /^(?:@|\/link)|(?:cmake|ctest|cmd|powershell)\.exe$/i.test(arg)));
    assert.throws(() => cam05ObjectCommands(kit, source, [...scope, cam05Entry]), /SCOPE_DENIED/);
  }
});

const cam05Exports = ["cam05_create", "cam05_process", "cam05_destroy", "cam05_version", "Java_fixture_camera_Run"];
const cmakeVersion = "3.31.6";
const ndkVersion = "30.0.12345678";
const windowsSdkVersion = "10.0.26100.0";

test("CAM-05 plans run fixed isolated CMake, CTest and Android native commands", () => {
  const source = resolve("snapshot with spaces");
  const systemRoot = resolve("Windows");
  const toolchain = { root: resolve("owner toolchain"), sha256: "a".repeat(64) };
  const openCv = { root: resolve("prepared OpenCV"), sha256: "b".repeat(64) };
  const base = { toolchain, openCv, cmakeVersion };
  const cmake = join(toolchain.root, "cmake", "bin", "cmake.exe");
  const ctest = join(toolchain.root, "cmake", "bin", "ctest.exe");
  const build = join(source, "bridge-runtime", "build");
  const result = join(source, "bridge-runtime", "result");
  const windows = planCam05("cam05-windows-x64", { ...base, windowsSdkVersion }, source, systemRoot);
  const android = planCam05("cam05-android-arm64", { ...base, ndkVersion, exports: cam05Exports }, source, systemRoot);
  for (const plan of [windows, android]) {
    assert.deepEqual(plan.commands[0], [cmake, "-P", join(source, "bridge-runtime", "pinned-cmake.cmake")]);
    assert.deepEqual(plan.commands[1].slice(0, 7), [cmake, "-S", join(source, cam05Source), "-B", build, "-G", "Ninja"]);
    assert.ok(plan.commands[1].includes("-DCMAKE_MAKE_PROGRAM=" + join(toolchain.root, "ninja", "ninja.exe")));
    assert.ok(plan.commands[1].includes("-DFETCHCONTENT_FULLY_DISCONNECTED=ON"));
    assert.equal(plan.env.TEMP, join(source, "bridge-runtime", "temp"));
    assert.equal(plan.env.USERPROFILE, plan.env.TEMP);
    assert.equal(plan.env.XDG_CACHE_HOME, plan.env.TEMP);
    assert.equal(plan.env.PATH.split(";").at(-1), join(systemRoot, "System32"));
    assert.ok(Object.keys(plan.env).every(key => ["CI", "TEMP", "TMP", "HOME", "USERPROFILE", "XDG_CACHE_HOME", "PATH", "INCLUDE", "LIB"].includes(key)));
  }
  assert.ok(windows.commands[1].includes("-DCMAKE_CXX_COMPILER=" + join(toolchain.root, "msvc", "bin", "Hostx64", "x64", "cl.exe")));
  assert.ok(windows.commands[1].includes("-DOpenCV_DIR=" + join(openCv.root, "opencv/build")));
  assert.deepEqual(windows.commands.slice(2), [
    [cmake, "--build", build, "--parallel", "2"],
    [ctest, "--test-dir", build, "--build-config", "Release", "--parallel", "2", "--output-on-failure",
      "--no-tests=error", "--output-junit", join(result, cam05Output["cam05-windows-x64"])],
  ]);
  for (const argument of ["-DANDROID_ABI=arm64-v8a", "-DANDROID_PLATFORM=android-24", "-DANDROID_STL=c++_static",
    "-DOpenCV_STATIC=ON", "-DOpenCV_DIR=" + join(openCv.root, "sdk/native/jni"), "-DCMAKE_LIBRARY_OUTPUT_DIRECTORY=" + result,
    "-DCMAKE_TOOLCHAIN_FILE=" + join(toolchain.root, "ndk", "build", "cmake", "android.toolchain.cmake")]) {
    assert.ok(android.commands[1].includes(argument), argument);
  }
  assert.deepEqual(android.commands.slice(2), [[cmake, "--build", build, "--parallel", "2", "--target", "cam05_core"]]);
  assert.throws(() => planCam05("cam05-android-arm64", { ...base, windowsSdkVersion }, source, systemRoot), /do not match/);
});

test("CAM-05 binds exact reviewed C, C++, headers, CMake files and tests", () => {
  const filenames = [cam05Entry, cam05Source + "/impl.cpp", cam05Source + "/tests/smoke.cpp",
    cam05Source + "/cmake/options.cmake", cam05Source + "/tests/inputs.json", cam05Reference + "/native/kernel.c",
    cam05Reference + "/contract/abi.h"];
  assert.ok(filenames.every(cam05SourcePath));
  for (const path of [cam05Source + "/../other.cpp", cam05Source + "/tools/run.ps1",
    cam05Source + "/toolchain.exe", "web/extra.cpp", cam05Reference + "x/impl.cpp"]) {
    assert.equal(cam05SourcePath(path), false, path);
  }
  const files = new Map(filenames.map(path => [path, Buffer.from(path)]));
  const pins = Object.fromEntries([...files].map(([path, bytes]) => [path, nativeHash(bytes)]));
  assert.equal(cam05SourceHash(pins, files), nativeHash(JSON.stringify([...files.keys()].sort().map(path => [path, pins[path]]))));
  assert.equal(cam05SourceHash(pins, new Map([...files].slice(1))), null);
  assert.equal(cam05SourceHash(pins, new Map([...files, [cam05Source + "/unreviewed.cc", Buffer.from("extra")]])), null);
  assert.equal(cam05SourceHash(pins, new Map([...files, [cam05Entry, Buffer.from("modified")]])), null);
});

test("CAM-05 refuses changed prepared bytes, missing layout, bad NDK pins and cancelled verification", async t => {
  const scratch = await realpath(await mkdtemp(join(process.env.XDG_CACHE_HOME || tmpdir(), "cam05-kit-")));
  t.after(() => rm(scratch, { recursive: true }));
  const toolchain = { root: join(scratch, "toolchain"), sha256: "" };
  const openCv = { root: join(scratch, "opencv"), sha256: "" };
  const recipe = "cam05-android-arm64";
  const source = join(scratch, "snapshot");
  const system = resolve("Windows");
  const kit = { toolchain, openCv, cmakeVersion, ndkVersion, exports: cam05Exports };
  const plan = planCam05(recipe, kit, source, system);
  for (const [tree, paths] of [[toolchain, plan.requiredTools], [openCv, plan.requiredSdk]]) {
    for (const relativePath of paths) {
      const path = join(tree.root, relativePath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, relativePath === "ndk/source.properties" ? "Pkg.Revision = " + ndkVersion + "\r\n" : relativePath);
    }
    tree.sha256 = (await inspectCam05Tree(tree.root)).sha256;
  }
  assert.ok(literalNativeRoot(openCv.root));
  assert.equal(literalNativeRoot(openCv.root + "{wildcard}"), false);
  assert.equal(overlapsNativeRoot(openCv.root, join(openCv.root, "nested")), true);
  assert.equal(overlapsNativeRoot(openCv.root, toolchain.root), false);
  await verifyCam05Kit(recipe, kit, source, system);
  await assert.rejects(verifyCam05Kit(recipe, { ...kit, ndkVersion: "30.1.12345678" }, source, system), /version differs/);
  await assert.rejects(verifyCam05Kit(recipe, kit, source, system, undefined, () => true), /stopped/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(verifyCam05Kit(recipe, kit, source, system, controller.signal), { name: "AbortError" });
  const extra = join(openCv.root, "empty");
  await mkdir(extra);
  await assert.rejects(verifyCam05Kit(recipe, kit, source, system), /differs from its pin/);
  await rm(extra, { recursive: true });
  const config = join(openCv.root, plan.requiredSdk[0]);
  await writeFile(config, "changed");
  await assert.rejects(verifyCam05Kit(recipe, kit, source, system), /differs from its pin/);
  await rm(config);
  openCv.sha256 = (await inspectCam05Tree(openCv.root)).sha256;
  await assert.rejects(verifyCam05Kit(recipe, kit, source, system), /fixed layout/);
});

function cam05Elf({ exports = cam05Exports, needed = "libc.so", machine = 183, soname = "libcam05_core.so",
  unresolved = false, pathTag = 0 } = {}) {
  const program = 64, sections = 192, symbols = sections + 5 * 64;
  const strings = symbols + 24 * (exports.length + 1), dynamic = strings + 256;
  const elf = Buffer.alloc(dynamic + 64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  elf.writeUInt16LE(3, 16);
  elf.writeUInt16LE(machine, 18);
  elf.writeUInt32LE(1, 20);
  elf.writeBigUInt64LE(BigInt(program), 32);
  elf.writeBigUInt64LE(BigInt(sections), 40);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(2, 56);
  elf.writeUInt16LE(64, 58);
  elf.writeUInt16LE(5, 60);
  elf.writeUInt32LE(1, program);
  elf.writeUInt32LE(2, program + 56);
  elf.writeBigUInt64LE(BigInt(dynamic), program + 64);
  elf.writeBigUInt64LE(64n, program + 88);
  const section = (index, type, start, size, link = 0, stride = 0) => {
    const pos = sections + index * 64;
    elf.writeUInt32LE(type, pos + 4);
    elf.writeBigUInt64LE(BigInt(start), pos + 24);
    elf.writeBigUInt64LE(BigInt(size), pos + 32);
    elf.writeUInt32LE(link, pos + 40);
    elf.writeBigUInt64LE(BigInt(stride), pos + 56);
  };
  section(1, 11, symbols, (exports.length + 1) * 24, 2, 24);
  section(2, 3, strings, 256);
  section(3, 6, dynamic, 64, 2, 16);
  section(4, 1, 0, 0);
  let next = 1;
  const name = value => {
    const offset = next;
    next += elf.write(value, strings + offset, "ascii") + 1;
    return offset;
  };
  for (const [index, value] of exports.entries()) {
    const pos = symbols + (index + 1) * 24;
    elf.writeUInt32LE(name(value), pos);
    elf[pos + 4] = 0x12;
    elf.writeUInt16LE(unresolved && index === 0 ? 0 : 4, pos + 6);
  }
  elf.writeBigUInt64LE(1n, dynamic);
  elf.writeBigUInt64LE(BigInt(name(needed)), dynamic + 8);
  elf.writeBigUInt64LE(14n, dynamic + 16);
  elf.writeBigUInt64LE(BigInt(name(soname)), dynamic + 24);
  elf.writeBigUInt64LE(BigInt(pathTag), dynamic + 32);
  return elf;
}

test("CAM-05 verifies Android ELF64 AArch64 exports and static OpenCV linkage from the retained bytes", () => {
  assert.deepEqual(cam05AndroidAbi(cam05Elf(), cam05Exports), {
    format: "ELF64", machine: "AArch64", soname: "libcam05_core.so", exports: [...cam05Exports].sort(), needed: ["libc.so"],
  });
  for (const change of [{ machine: 62 }, { needed: "libopencv_core.so" }, { needed: "libc++_shared.so" }, { pathTag: 29 },
    { soname: "libother.so" }, { unresolved: true }, { exports: cam05Exports.slice(1) },
    { exports: [...cam05Exports, "cam05_extra"] }]) {
    assert.equal(cam05AndroidAbi(cam05Elf(change), cam05Exports), null, JSON.stringify(change));
  }
  assert.equal(cam05AndroidAbi(cam05Elf().subarray(0, 430), cam05Exports), null);
});

test("candidate preparation writes only the exact bundle and its receipt to a fresh scratch directory", async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "bridge-maintenance-candidate-"));
  const target = join(scratch, "candidate");
  const candidate = Buffer.from("synthetic bundle bytes");
  const pins = { baseBundleSha256: "a".repeat(64), addonSha256: "b".repeat(64),
    sourceSha256: "c".repeat(64), bridgeVersion: "1.7.0-rc.48" };
  const prepared = await writeMaintenanceCandidate(target, candidate, pins);
  const receipt = await readFile(join(target, "candidate.json"));
  assert.deepEqual(await readFile(join(target, "index.mjs")), candidate);
  assert.equal(prepared.receiptSha256, createHash("sha256").update(receipt).digest("hex"));
  assert.equal(JSON.parse(receipt).bundleSha256, prepared.bundleSha256);
  await assert.rejects(() => writeMaintenanceCandidate(target, candidate, pins), { code: "EEXIST" });
  await assert.rejects(() => writeMaintenanceCandidate(join(import.meta.dirname, "denied-test-output"), candidate, pins), /outside/);
  await assert.rejects(() => writeMaintenanceCandidate(join(scratch, "invalid"), candidate, { ...pins, addonSha256: "" }), /exact installed base pin/);
});

test("the snapshot resolver keeps all three test entries distinct and resolves relative .js source to .ts", async () => {
  const root = resolve(import.meta.dirname, "..");
  let onResolve, onLoad;
  snapshotInputs(root).setup({
    onResolve: (_, handler) => { onResolve = handler; },
    onLoad: (_, handler) => { onLoad = handler; },
  });
  for (const name of ["npm-dependencies", "dependency-cache", "browser-check"]) {
    const path = join(root, "src", name + ".ts");
    const entry = await onResolve({ kind: "entry-point", path });
    assert.deepEqual(entry, { path, namespace: "bridge-input" });
    assert.equal((await onLoad(entry)).loader, "ts");
  }
  const importer = join(root, "src", "dependency-cache.ts");
  assert.equal((await onResolve({kind:"import-statement", path:"./npm-dependencies.js", importer})).path,
    join(root, "src", "npm-dependencies.ts"));
  assert.deepEqual(await onResolve({kind:"import-statement", path:"node:fs", importer}), {path:"node:fs", external:true});
  await assert.rejects(() => onResolve({kind:"entry-point", path:"../elsewhere.ts"}), /outside/);
});

test("bare imports use only the snapshot dependencies and preserve conditional exports", async () => {
  const parent = await mkdtemp(join(tmpdir(), "bridge-build-resolution-"));
  const root = join(parent, "snapshot");
  const importer = join(root, "src", "source.ts");
  const foreign = join(parent, "node_modules", "foreign");
  const local = join(root, "node_modules", "local");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(foreign, { recursive: true });
  await mkdir(local, { recursive: true });
  await writeFile(join(foreign, "index.js"), "throw Error('ancestor package');");
  await writeFile(join(local, "entry.cjs"), "module.exports = true;");
  await writeFile(join(local, "package.json"), JSON.stringify({
    name: "local", exports: { "./entry": { require: "./entry.cjs" } },
  }));
  let onResolve;
  snapshotInputs(root).setup({ onResolve: (_, handler) => { onResolve = handler; }, onLoad() {} });
  const requireFromSnapshot = path => onResolve({ kind: "require-call", path, importer });
  assert.equal((await requireFromSnapshot("local/entry")).path, join(local, "entry.cjs"));
  await assert.rejects(() => requireFromSnapshot("local/hidden"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  await assert.rejects(() => requireFromSnapshot("foreign"), /could not be resolved/);
  await assert.rejects(() => requireFromSnapshot("../../node_modules/foreign/index.js"), /outside/);
});

test("the terminal checkpoint must reproduce the checked bytes, including unchanged baseline files", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-task-terminal-"));
  const paths = ["a.ts", "b.ts"];
  for (const path of paths) await writeFile(join(root,path),path);
  const {checksum} = await captureTaskCheck(root, paths, path => readFile(join(root,path)), new AbortController().signal);
  const baseline = async path => path === "b.ts" ? "b.ts" : "old";
  const edited = {path:"a.ts", before:"old", after:"a.ts"};
  const check = (changes, omitted = 0) => checkpointMatchesCheck(checksum, paths, {changes,omitted}, baseline);
  assert.equal(await check([edited]), true);
  assert.equal(await check([{...edited, after:"later"}]), false);
  assert.equal(await check([edited],1), false);
  assert.equal(await check([{...edited, after:null}]), false);
  assert.equal(await check([edited, {...edited, path:"extra.ts"}]), false);
  assert.equal(await check([{...edited, after:"later"}, edited]), false);
});

test("task check source hash covers the exact registered paths and their captured bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-task-source-"));
  await mkdir(join(root, "web"));
  const file = join(root, "web", "app.ts");
  await writeFile(file, "original");
  const capture = (paths, signal = new AbortController().signal) =>
    captureTaskCheck(root, paths, path => readFile(join(root, path)), signal);
  const paths = ["web/app.ts"];
  const pinned = await capture(paths);
  assert.equal((await capture(paths)).checksum, pinned.checksum);
  await writeFile(file, "edit");
  assert.notEqual((await capture(paths)).checksum, pinned.checksum);
  assert.equal(pinned.files.get(paths[0]).toString(), "original");
  await assert.rejects(() => capture([...paths, "missing.ts"]), /Incomplete/);
  await assert.rejects(() => capture([...paths, "web/APP.ts"]), /manifest/);
  await assert.rejects(() => capture(paths, AbortSignal.abort()), {name:"AbortError"});
  await mkdir(join(root, ".bridge-inputs"));
  await assert.rejects(() => capture(paths), /registered file set/);
});

async function readReceipt(temp) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = await readFile(join(temp, "bridge-check.result.json"), "utf8");
    if (text) return JSON.parse(text);
    await delay(50);
  }
  assert.fail("Timed out waiting for the task check receipt.");
}

test("one empty task signal produces one receipt even when the signal remains present", async () => {
  const temp = await mkdtemp(join(tmpdir(), "bridge-task-check-"));
  const expected = {checkId:"types", status:"passed", checkRunId:"fixture", sourceHash:"a".repeat(64), exitCode:0};
  let calls = 0;
  const close = await taskCheckMailbox(temp, "types", new AbortController().signal, async () => {
    calls++;
    await delay(450);
    return expected;
  });
  await writeFile(join(temp, "bridge-check.request"), "");
  assert.deepEqual(await readReceipt(temp), expected);
  await delay(250);
  assert.deepEqual(await close(), expected);
  assert.equal(calls, 1);
});

test("a payload cannot select a project, executable or arguments", async () => {
  const temp = await mkdtemp(join(tmpdir(), "bridge-task-denied-"));
  let calls = 0;
  const close = await taskCheckMailbox(temp, "types", new AbortController().signal, async () => { calls++; });
  await writeFile(join(temp, "bridge-check.request"), JSON.stringify({projectId:"other", args:["--help"]}));
  assert.deepEqual(await readReceipt(temp), {checkId:"types", status:"unavailable"});
  await close();
  assert.equal(calls, 0);
});

test("ending a task interrupts its active check and waits for cleanup", async () => {
  const temp = await mkdtemp(join(tmpdir(), "bridge-task-stop-"));
  const started = Promise.withResolvers();
  const close = await taskCheckMailbox(temp, "types", new AbortController().signal, async signal => {
    started.resolve();
    await delay(5000, undefined, {signal});
    assert.fail("Check continued after its parent ended.");
  });
  await writeFile(join(temp, "bridge-check.request"), "");
  // Keep the synthetic caller alive while the production polling timer is unreferenced.
  const alive = setTimeout(() => started.reject(Error("No request observed.")), 3000);
  try { await started.promise; } finally { clearTimeout(alive); }
  assert.deepEqual(await close(), {checkId:"types", status:"cancelled"});
});

// Generated 1x1 black JPEG.
const syntheticJpeg = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==",
    "base64");

function privateReplayFixture() {
  const hash = data => createHash("sha256").update(data).digest("hex");
  const now = 100;
  const taskId = randomUUID(), projectId = "synthetic-vision", checkId = "replay";
  const java = new Map([["Vision.java", "final class Vision {}"], ["Score.java", "final class Score {}"]]);
  const source = { paths:[...java.keys()], hash:taskCheckSourceHash(java) };
  const files = { jpeg:syntheticJpeg, expectations:Buffer.from('{"expected":true}') };
  const inputs = Object.fromEntries(Object.entries(files).map(([role, bytes]) =>
    [role, {inputId:randomUUID(), bytes:bytes.length, sha256:hash(bytes), expires:200}]));
  const registration = {checkId, imageId:"sha256:" + "a".repeat(64), jdkVersion:"21.0.13.1+2-LTS",
    harnessSha256:"b".repeat(64), sourceHash:source.hash, sourcePaths:source.paths, inputs};
  const live = Object.entries(files).map(([role, bytes]) =>
    ({ bytes, approval:{projectId, privateReplayRole:role, ...inputs[role]} }));
  const approvals = live.map(input => input.approval);
  return { taskId, projectId, checkId, now, source, registration, live, approvals };
}

test("private replay binds the task, owner registration, source bytes and exact role approvals", () => {
  const { taskId, projectId, checkId, registration, source, approvals, now } = privateReplayFixture();
  const bind = (options = {}) => bindPrivateReplay(options.taskId ?? taskId, options.projectId ?? projectId, options.checkId ?? checkId,
    options.registration ?? registration, options.source ?? source, options.approvals ?? approvals, options.now ?? now);
  const binding = bind();
  assert.equal(binding.authorization, "owner_registered_private_jvm_replay");
  assert.deepEqual([binding.taskId, binding.projectId, binding.checkId, binding.sourceHash], [taskId, projectId, checkId, source.hash]);
  assert.deepEqual(bind({ approvals:[...approvals].reverse(), source:{...source, paths:[...source.paths].reverse()} }), binding);
  assert.notEqual(bind({ taskId:randomUUID() }).bindingHash, binding.bindingHash);
  assert.notEqual(bind({ registration:{...registration, harnessSha256:"c".repeat(64)} }).registrationHash, binding.registrationHash);
  assert.notEqual(bind({ registration:{...registration, imageId:"sha256:" + "c".repeat(64)} }).registrationHash, binding.registrationHash);
  for (const jdkVersion of ["21.0.10+7", "21.0.13.1+2", "21.0.13.1+3-LTS"]) {
    assert.notEqual(bind({ registration:{...registration, jdkVersion} }).registrationHash, binding.registrationHash);
  }
  assert.equal(bind({ projectId:"other" }), null);
  assert.equal(bind({ checkId:"other" }), null);
  assert.equal(bind({ source:{...source, hash:"0".repeat(64)} }), null);
  assert.equal(bind({ source:{...source, paths:["Vision.java", "extra.java"]} }), null);
  assert.equal(bind({ source:{...source, paths:["vision.java", "Score.java"]} }), null);
  assert.equal(bind({ registration:{...registration, sourcePaths:["../Vision.java", "Score.java"]},
    source:{...source, paths:["../Vision.java", "Score.java"]} }), null);
  assert.equal(bind({ registration:{...registration, imageId:"jdk:21"} }), null);
  for (const jdkVersion of ["21 --version", "21.0.13.1.1+2-LTS", "21.0.13.1+2-lts",
    "21.0.13.1+2-LTS-extra", "21.0.13.1+2-LTS\n", "21.0.13.1+2-LTS;echo", "21.0.13.1+02-LTS"]) {
    assert.equal(bind({ registration:{...registration, jdkVersion} }), null, JSON.stringify(jdkVersion));
  }
  assert.equal(bind({ taskId:"another-task" }), null);
  assert.equal(bind({ approvals:[approvals[0]] }), null);
  assert.equal(bind({ approvals:[approvals[0], approvals[0]] }), null);
  assert.equal(bind({ approvals:[{...approvals[0], privateReplayRole:"expectations"}, approvals[1]] }), null);
  assert.equal(bind({ approvals:[{...approvals[0], bytes:1}, approvals[1]] }), null);
  assert.equal(bind({ approvals:[{...approvals[0], sha256:"0".repeat(64)}, approvals[1]] }), null);
  assert.equal(bind({ approvals:[{...approvals[0], expires:201}, approvals[1]] }), null);
  assert.equal(bind({ now:200 }), null);
});

test("private replay requires fresh metadata and exact bytes at the staging boundary", () => {
  const { taskId, projectId, checkId, registration, source, live, approvals, now } = privateReplayFixture();
  const binding = bindPrivateReplay(taskId, projectId, checkId, registration, source, approvals, now);
  registration.inputs.jpeg.sha256 = "0".repeat(64);
  assert.notEqual(binding.inputs.jpeg.sha256, registration.inputs.jpeg.sha256);
  assert.equal(bindPrivateReplay(taskId, projectId, checkId, registration, source, approvals, now), null);
  assert.equal(privateReplayBytesMatch(binding, live, now), true);
  assert.equal(privateReplayBytesMatch(binding, live, 200), false);
  assert.equal(privateReplayBytesMatch(binding, live.slice(0, 1), now), false);
  assert.equal(privateReplayBytesMatch(binding, [live[0], live[0]], now), false);
  const changed = Buffer.from(live[0].bytes);
  changed[changed.length - 4] ^= 1;
  assert.equal(privateReplayBytesMatch(binding, [{...live[0], bytes:changed}, live[1]], now), false);
  assert.equal(privateReplayBytesMatch(binding, [{...live[0], bytes:changed.subarray(1)}, live[1]], now), false);
  assert.equal(privateReplayBytesMatch(binding, [{...live[0], approval:{...approvals[0], projectId:"other"}}, live[1]], now), false);
  assert.equal(privateReplayBytesMatch(binding, [{...live[0], approval:{...approvals[0], privateReplayRole:"expectations"}}, live[1]], now), false);
});

test("private replay receipts admit two fixed frames after confirmed cleanup", () => {
  const { taskId, projectId, checkId, registration, source, approvals, now } = privateReplayFixture();
  const binding = bindPrivateReplay(taskId, projectId, checkId, registration, source, approvals, now);
  const receipt = (frame, cleaned = true) => privateReplayReceipt(binding, Buffer.from(frame), cleaned);
  for (const status of ["passed","failed"]) {
    assert.deepEqual(receipt(JSON.stringify({ status })), {status, bindingHash:binding.bindingHash});
  }
  assert.equal(receipt('{"status":"passed"}', false), null);
  assert.equal(receipt('{"status":"passed"}', "true"), null);
  for (const frame of ['{"status":"passed","data":"synthetic"}', '{"status":"failed","status":"passed"}',
    '{"status":"stored"}', '{"status":"passed"}\n', '{"status":"passed"}synthetic', '{"status":"passed"}'.repeat(5000)]) {
    assert.equal(receipt(frame), null);
  }
});

const syntheticPins = {
  imageId: "sha256:" + "a".repeat(64),
  jdkVersion: "21.0.13.1+2-LTS",
  harnessSha256: syntheticJvmHarnessSha256,
};

async function syntheticTemp(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "bridge-jvm-test-")));
  const previous = Object.fromEntries(["TMPDIR", "TEMP", "TMP"].map(key => [key, process.env[key]]));
  for (const key of Object.keys(previous)) process.env[key] = temp;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(await realpath(temp), temp);
    await rm(temp, { recursive: true });
  });
  return join(temp, syntheticJvmScratchName);
}

function fakeJvmDocker(options = {}) {
  const calls = [];
  const id = "b".repeat(64);
  let name;
  let removed = false, waited = false, exit;
  const docker = async (args, signal) => {
    if (signal.aborted) return null;
    calls.push(args);
    const [entity, operation] = args;
    if (entity === "info") return waited && options.disconnectAfterWait
      ? null : "linux synthetic-engine-id true true true true\n";
    if (entity === "image") {
      // Docker 29 inspect may omit the Config keys instead of emitting null.
      assert.deepEqual(args, ["image", "inspect", "--format",
        '[{{json .Id}},{{json .Os}},{{json (index .Config "Volumes")}},{{json (index .Config "Healthcheck")}}]',
        syntheticPins.imageId]);
      const { Volumes = null, Healthcheck = null } = options.imageConfig ?? {};
      return options.inspection ?? JSON.stringify([
        options.imageId ?? syntheticPins.imageId, options.imageOs ?? "linux", Volumes, Healthcheck,
      ]) + "\n";
    }
    if (operation === "create") {
      name = args[args.indexOf("--name") + 1];
      const [harness, version] = args.slice(-2);
      exit = options.exit ?? (harness === syntheticPins.harnessSha256 &&
        version === (options.runtimeVersion ?? syntheticPins.jdkVersion) ? "0" : "1");
      return options.lostCreate ? null : id + "\n";
    }
    if (operation === "start") return id + "\n";
    if (operation === "wait") {
      waited = true;
      await options.onWait?.();
      return signal.aborted ? null : exit + "\n";
    }
    if (operation === "inspect") {
      const target = id + " " + syntheticPins.imageId + " /" + name;
      if (args[3].endsWith("{{.State.ExitCode}}")) return target + (options.state ?? " exited false " + exit) + "\n";
      if (args[3].endsWith("{{.State.Status}}")) return target + " created\n";
      return target + "\n";
    }
    if (operation === "rm") {
      removed = !options.cannotRemove;
      return removed ? id + "\n" : null;
    }
    if (operation === "ls") return removed ? "" : id + "\n";
    assert.fail("Unexpected Docker control command");
  };
  return { calls, testTransport: docker, id };
}

test("the synthetic JVM uses only a pinned Linux image, fixed bindings and detached bounded execution", async t => {
  const scratch = await syntheticTemp(t);
  const fake = fakeJvmDocker();
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "passed");
  const create = fake.calls.find(args => args[1] === "create");
  const flag = name => create[create.indexOf(name) + 1];
  for (const [key, value] of Object.entries({
    "--pull":"never", "--network":"none", "--ipc":"none", "--user":"10001:10001", "--cap-drop":"ALL",
    "--security-opt":"no-new-privileges", "--log-driver":"none", "--cpus":"1", "--memory":"512m",
    "--memory-swap":"512m", "--pids-limit":"64", "--entrypoint":"/usr/bin/env",
  })) assert.equal(flag(key), value, key);
  assert.ok(create.includes("--read-only"));
  assert.ok(create.includes("--no-healthcheck"));
  assert.equal(flag("--tmpfs"), "/scratch:rw,noexec,nosuid,nodev,size=32m,mode=1777");
  assert.equal(create[create.indexOf("--entrypoint") + 2], syntheticPins.imageId);
  assert.deepEqual(create.slice(-2), [syntheticPins.harnessSha256, syntheticPins.jdkVersion]);
  assert.deepEqual(create.flatMap((arg, index) => arg === "--mount" ? [create[index + 1]] : []), [
    "type=bind,source=" + join(scratch, "source") + ",target=/source,readonly,bind-recursive=disabled",
    "type=bind,source=" + join(scratch, "input") + ",target=/input,readonly,bind-recursive=disabled",
  ]);
  assert.deepEqual(fake.calls.find(args => args[1] === "start"), ["container", "start", fake.id]);
  assert.deepEqual(fake.calls.find(args => args[1] === "rm"), ["container", "rm", "--force", "--volumes", fake.id]);
  assert.equal(fake.calls.filter(args => args[1] === "ls").length, 2);
  assert.ok(fake.calls.every(args => !["logs", "cp", "exec"].includes(args[1])));
  await assert.rejects(stat(scratch), {code:"ENOENT"});
});

test("the synthetic JVM rejects non-fixtures, invalid pins and local image drift before container creation", async t => {
  const scratch = await syntheticTemp(t);
  const fake = fakeJvmDocker({imageId:"sha256:" + "d".repeat(64)});
  assert.equal(await runSyntheticJvmReplay({...syntheticPins, harnessSha256:"f".repeat(64)}, syntheticJpeg, undefined, fake),
    "invalid_fixture_or_pins");
  assert.equal(await runSyntheticJvmReplay(syntheticPins, Buffer.from("synthetic but unpinned"), undefined, fake),
    "invalid_fixture_or_pins");
  assert.deepEqual(fake.calls, []);
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "image_unavailable");
  assert.ok(!fake.calls.some(args => args[1] === "create"));
  await assert.rejects(stat(scratch), {code:"ENOENT"});
});

test("the synthetic JVM accepts Docker 29 absent, null and empty volume maps and rejects unsafe metadata", async t => {
  const scratch = await syntheticTemp(t);
  for (const imageConfig of [{}, {Volumes:null, Healthcheck:null}, {Volumes:{}}]) {
    const fake = fakeJvmDocker({imageConfig});
    assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "passed");
    assert.ok(fake.calls.some(args => args[1] === "rm"));
    await assert.rejects(stat(scratch), {code:"ENOENT"});
  }
  for (const options of [{imageConfig:{Volumes:{"/scratch":{}}}}, {imageConfig:{Volumes:[]}},
    {imageConfig:{Volumes:""}}, {imageConfig:{Volumes:false}}, {imageConfig:{Volumes:0}},
    {imageConfig:{Healthcheck:{Test:["CMD","true"]}}}, {imageConfig:{Healthcheck:{}}},
    {imageConfig:{Healthcheck:false}}, {imageOs:"windows"}, {inspection:"malformed"},
    {inspection:JSON.stringify([syntheticPins.imageId, "linux", null])}]) {
    const fake = fakeJvmDocker(options);
    assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "image_unavailable");
    assert.ok(!fake.calls.some(args => args[1] === "create"));
    await assert.rejects(stat(scratch), {code:"ENOENT"});
  }
});

test("the synthetic JVM requires matching build and LTS pins and cleans up version mismatches", async t => {
  const scratch = await syntheticTemp(t);
  for (const jdkVersion of ["21.0.13.1+2", "21.0.13.1+3-LTS", "21.0.13+2-LTS"]) {
    const fake = fakeJvmDocker();
    assert.equal(await runSyntheticJvmReplay({...syntheticPins, jdkVersion}, syntheticJpeg, undefined, fake), "failed");
    assert.equal(fake.calls.find(args => args[1] === "create").at(-1), jdkVersion);
    assert.ok(fake.calls.some(args => args[1] === "rm"));
    await assert.rejects(stat(scratch), {code:"ENOENT"});
  }
});

test("the synthetic JVM requires explicit absolute CLI pins before contacting Docker", async t => {
  const scratch = await syntheticTemp(t);
  for (const options of [undefined, {dockerPin:{executable:"docker.exe", sha256:"a".repeat(64)}},
    {dockerPin:{executable:process.execPath, sha256:"invalid"}}]) {
    assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, options), "engine_unavailable");
    await assert.rejects(stat(scratch), {code:"ENOENT"});
  }
});

test("the synthetic JVM requires matching wait and exit evidence and still cleans up a stopped request", async t => {
  const scratch = await syntheticTemp(t);
  const inconsistent = fakeJvmDocker({state:" exited false 1"});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, inconsistent), "unavailable");
  const failed = fakeJvmDocker({exit:"1"});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, failed), "failed");
  const parent = new AbortController();
  const cancelled = fakeJvmDocker({onWait: () => parent.abort()});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, parent.signal, cancelled), "cancelled");
  const wall = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", ms => ms === 60_000 ? wall.signal : timeout(ms));
  const timedOut = fakeJvmDocker({onWait: () => wall.abort()});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, timedOut), "timed_out");
  for (const fake of [inconsistent, failed, cancelled, timedOut]) assert.ok(fake.calls.some(args => args[1] === "rm"));
  await assert.rejects(stat(scratch), {code:"ENOENT"});
});

test("the synthetic JVM blocks duplicate use and retains intent after cleanup cannot be confirmed", async t => {
  const scratch = await syntheticTemp(t);
  let duplicate;
  const fake = fakeJvmDocker({cannotRemove:true, onWait:async () => {
    duplicate = await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake);
  }});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "cleanup_pending");
  assert.equal(duplicate, "busy");
  const intent = JSON.parse(await readFile(join(scratch, "run.json"), "utf8"));
  assert.match(intent.name, /^codex-bridge-rc43-[a-f0-9-]{36}$/);
  assert.equal(intent.image, syntheticPins.imageId);
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "busy");
  assert.equal(fake.calls.filter(args => args[1] === "create").length, 1);
});

test("the synthetic JVM keeps a lost create reply pending because an absent name can be stale", async t => {
  const scratch = await syntheticTemp(t);
  const fake = fakeJvmDocker({lostCreate:true});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "cleanup_pending");
  assert.ok((await stat(join(scratch, "run.json"))).isFile());
  assert.ok(!fake.calls.some(args => ["start", "ls", "rm"].includes(args[1])));
});

test("the synthetic JVM suppresses a passing result when the daemon disconnects before cleanup", async t => {
  const scratch = await syntheticTemp(t);
  const fake = fakeJvmDocker({disconnectAfterWait:true});
  assert.equal(await runSyntheticJvmReplay(syntheticPins, syntheticJpeg, undefined, fake), "cleanup_pending");
  assert.ok(fake.calls.some(args => args[1] === "wait"));
  assert.ok(!fake.calls.some(args => args[1] === "rm"));
  assert.ok((await stat(join(scratch, "run.json"))).isFile());
});

if (process.env.CODEX_BRIDGE_SYNTHETIC_JVM_IMAGE !== undefined) {
  test("owner synthetic JVM Docker acceptance", async () => {
    const pins = { imageId:process.env.CODEX_BRIDGE_SYNTHETIC_JVM_IMAGE,
      jdkVersion:process.env.CODEX_BRIDGE_SYNTHETIC_JVM_JDK ?? "",
      harnessSha256:process.env.CODEX_BRIDGE_SYNTHETIC_JVM_HARNESS ?? "" };
    const options = { dockerPin: { executable:process.env.CODEX_BRIDGE_SYNTHETIC_JVM_DOCKER_EXE ?? "",
      sha256:process.env.CODEX_BRIDGE_SYNTHETIC_JVM_DOCKER_SHA256 ?? "" } };
    assert.equal(await runSyntheticJvmReplay(pins, syntheticJpeg, undefined, options), "passed");
    const jdkVersion = pins.jdkVersion.endsWith("-LTS") ? pins.jdkVersion.slice(0, -4) : pins.jdkVersion + "-LTS";
    assert.equal(await runSyntheticJvmReplay({...pins, jdkVersion}, syntheticJpeg, undefined, options), "failed");
    const pinnedDigest = options.dockerPin.sha256;
    const wrongDigest = (pinnedDigest.startsWith("0") ? "1" : "0") + pinnedDigest.slice(1);
    assert.equal(await runSyntheticJvmReplay(pins, syntheticJpeg, undefined,
      {dockerPin:{...options.dockerPin, sha256:wrongDigest}}), "engine_unavailable");
  });
}
