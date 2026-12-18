import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { publishFile } from "../src/file-publication.ts";
import { encodeWindowsJobStop, finishTree, isWindowsJobSupervisorPath, parseWindowsJobExit,
  parseWindowsJobReady, windowsJobFrameBytes } from "../src/process-tree.ts";

const scratch = () => mkdtemp(join(tmpdir(), "bridge-pub-"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

test("Bridge maintenance validates exact registered evidence and reads durable owner outcomes", async t => {
  // Resolve the production TS import when running the source fixture directly.
  const hook = registerHooks({ resolve(specifier, context, next) {
    return next(specifier === "./file-publication.js" && context.parentURL === new URL("../src/artifacts.ts", import.meta.url).href
      ? "./file-publication.ts" : specifier, context);
  } });
  const { requestMaintenance, maintenanceStatus } = await import("../src/artifacts.ts").finally(() => hook.deregister());
  const root = await mkdtemp(join(process.env.XDG_CACHE_HOME || tmpdir(), "bridge-maintenance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inbox = join(root, "inbox"), state = join(root, "state"), installed = join(root, "dist");
  const [buildRunId, coreRunId, regressionRunId] = Array.from({ length: 3 }, () => randomUUID());
  const artifacts = join(state, "build-checks", buildRunId, "artifacts");
  for (const dir of ["requests", "results", "candidate"]) await mkdir(join(inbox, dir), { recursive: true });
  await mkdir(artifacts, { recursive: true });
  await mkdir(installed);
  const base = "synthetic installed bundle", bundle = "synthetic verified build", addon = "synthetic addon";
  const artifact = join(artifacts, "codex-bridge.mjs"), target = join(installed, "index.mjs");
  await writeFile(artifact, bundle);
  await writeFile(target, base);
  await writeFile(join(installed, "windows-job-host.node"), addon);
  const bridgeVersion = "1.7.0-rc.50", sourceSha256 = sha("reviewed source"), checkedSourceHash = sha("registered inputs");
  const receipt = JSON.stringify({ format: "codex-bridge-bundle-candidate-v1", bridgeVersion, sourceSha256,
    baseBundleSha256: sha(base), bundleSha256: sha(bundle), addonSha256: sha(addon) });
  const receiptFile = join(inbox, "candidate", "candidate.json");
  await writeFile(receiptFile, receipt);
  const input = { buildRunId, bridgeVersion, receiptSha256: sha(receipt) };
  const approval = JSON.stringify({ ...input, coreRunId, regressionRunId, sourceSha256, checkedSourceHash });
  const approvalFile = join(inbox, "approval.json"), requestId = sha(approval);
  const db = new DatabaseSync(join(state, "engineering.sqlite"));
  const tasks = new DatabaseSync(join(state, "tasks.sqlite"));
  try {
    db.exec("CREATE TABLE check_runs(id, project, root, workspace, state, spec, result); CREATE TABLE direct_reservations(task)");
    tasks.exec("CREATE TABLE tasks(state)");
    const checks = ["bridge-build", "bridge-tests-core", "bridge-tests"].map(recipe => ({ id: recipe, recipe }));
    const head = "b".repeat(40);
    for (const [index, run] of [buildRunId, coreRunId, regressionRunId].entries()) {
      const { id: checkId, recipe } = checks[index];
      db.prepare("INSERT INTO check_runs VALUES (?, 'codex-bridge', ?, NULL, 'completed', ?, ?)").run(run, root,
        JSON.stringify({ checkId, recipe, backend: "app-server", head, revision: null }),
        JSON.stringify({ exitCode: 0, workerClosed: true, sourceChanged: false, checkedSourceHash,
          artifacts: index ? [] : [{ name: "codex-bridge.mjs", checksum: sha(bundle), sourceHash: checkedSourceHash, head, bytes: bundle.length }] }));
    }
    const options = { inbox, state, installed, project: { root, checks } };
    const submit = (value = input) => requestMaintenance(options, value);
    await assert.rejects(submit(), /approval is unavailable/);
    await writeFile(approvalFile, approval);
    await assert.rejects(submit({ ...input, bridgeVersion: "1.7.0-rc.51" }), /owner's approved candidate/);
    await assert.rejects(submit({ ...input, path: "other.mjs" }), /Invalid maintenance record/);
    tasks.exec("INSERT INTO tasks VALUES ('running')");
    await assert.rejects(submit(), /Active or unreconciled/);
    tasks.exec("DELETE FROM tasks");
    db.exec("INSERT INTO direct_reservations VALUES ('unreconciled')");
    await assert.rejects(submit(), /Active or unreconciled/);
    db.exec("DELETE FROM direct_reservations");
    db.prepare("UPDATE check_runs SET state='failed' WHERE id=?").run(regressionRunId);
    await assert.rejects(submit(), /did not succeed/);
    db.prepare("UPDATE check_runs SET state='completed' WHERE id=?").run(regressionRunId);
    db.prepare("UPDATE check_runs SET result=json_set(result, '$.checkedSourceHash', 'wrong') WHERE id=?").run(coreRunId);
    await assert.rejects(submit(), /do not match the approved source/);
    db.prepare("UPDATE check_runs SET result=json_set(result, '$.checkedSourceHash', ?) WHERE id=?").run(checkedSourceHash, coreRunId);
    await writeFile(receiptFile, receipt + "\n");
    await assert.rejects(submit(), /candidate receipt changed/);
    await writeFile(receiptFile, receipt);
    await writeFile(target, "unexpected base");
    await assert.rejects(submit(), /installed base, candidate, or approval changed/);
    await writeFile(target, base);
    await writeFile(artifact, "changed build artifact");
    await assert.rejects(submit(), /installed base, candidate, or approval changed/);
    await writeFile(artifact, bundle);
    assert.deepEqual(await maintenanceStatus(inbox, requestId), { requestId, state: "unknown" });
    const queued = await Promise.all([submit(), submit()]);
    assert.deepEqual(queued, [0, 1].map(() => ({ requestId, ...input, state: "pending" })));
    assert.deepEqual(await readdir(join(inbox, "requests")), [requestId + ".json"]);
    assert.equal(await readFile(target, "utf8"), base);

    const outcome = (suffix, state, health) => writeFile(join(inbox, "results", requestId + suffix + ".json"), JSON.stringify({ state, health }));
    await outcome(".started", "starting", "unconfirmed");
    assert.equal((await maintenanceStatus(inbox, requestId)).state, "starting");
    await outcome(".result", "activated", "ready");
    assert.equal((await submit()).state, "activated");
    await rm(approvalFile);
    await outcome(".rollback", "rolled_back", "not_requested");
    assert.deepEqual(await maintenanceStatus(inbox, requestId), { requestId, ...input, state: "rolled_back", health: "not_requested" });
  } finally { db.close(); tasks.close(); }
});

test("competing publications deliver one complete file and preserve the winner on retry", async () => {
  const root = await scratch(), path = join(root, "export with spaces.txt");
  const inputs = [Buffer.alloc(80000, 13), Buffer.from("second")];
  const results = await Promise.allSettled(inputs.map(data => publishFile(path, data, sha(data))));
  const winner = results.findIndex(result => result.status === "fulfilled");
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].reason.code, "EEXIST");
  assert.deepEqual(await readFile(path), inputs[winner]);
  assert.deepEqual(await readdir(root), ["export with spaces.txt"]);
  await assert.rejects(publishFile(path, "retry", sha("retry"), {transaction: action => action()}), {code:"EEXIST"});
  assert.deepEqual(await readFile(path), inputs[winner]);
  assert.deepEqual(await readdir(root), ["export with spaces.txt"]);
});

test("partial data, checksum mismatch and revoked authorization leave the destination absent", async () => {
  const root = await scratch(), path = join(root, "result");
  await assert.rejects(publishFile(path, async stage => {
    await stage.writeFile("prefix");
    await assert.rejects(readFile(path), {code:"ENOENT"});
    throw new Error("writer interrupted");
  }, sha("complete")), /writer interrupted/);
  await assert.rejects(publishFile(path, "wrong", sha("expected")), /checksum/);
  await assert.rejects(publishFile(path, "ok", sha("ok"), {
    authorize: async () => { throw new Error("policy changed"); },
  }), /policy changed/);
  await assert.rejects(publishFile(path, "ok", sha("ok"), {
    transaction: () => { throw new Error("revision changed"); },
  }), /revision changed/);
  assert.deepEqual(await readdir(root), []);
  await publishFile(path, "retry", sha("retry"), {transaction: publish => publish()});
  assert.equal(await readFile(path, "utf8"), "retry");
  assert.deepEqual(await readdir(root), ["result"]);
});

test("staging path replacement fails closed and leaves the replacement in place", async () => {
  const root = await scratch(), path = join(root, "result");
  let replacement;
  await assert.rejects(publishFile(path, "verified", sha("verified"), {authorize: async () => {
    const [stage] = await readdir(root);
    replacement = join(root, stage);
    await rename(replacement, join(root, "original"));
    await writeFile(replacement, "new owner", {flag:"wx"});
  }}), /changed/);
  assert.equal(await readFile(replacement, "utf8"), "new owner");
  assert.equal(await readFile(join(root, "original"), "utf8"), "verified");
  await assert.rejects(readFile(path), {code:"ENOENT"});
});

test("replacement parent receives neither published bytes nor staging cleanup", async () => {
  const root = await scratch();
  const parent = join(root, "export"), original = join(root, "original");
  await mkdir(parent);
  await assert.rejects(publishFile(join(parent, "result"), "verified", sha("verified"), {authorize: async () => {
    const [stage] = await readdir(parent);
    await rename(parent, original);
    await mkdir(parent);
    await writeFile(join(parent, stage), "new owner", {flag:"wx"});
  }}), /changed/);
  const [unrelated] = await readdir(parent);
  assert.match(unrelated, /^\.bridge-.*\.tmp$/);
  assert.equal(await readFile(join(parent, unrelated), "utf8"), "new owner");
  assert.equal(await readFile(join(original, unrelated), "utf8"), "verified");
});

async function sample(t, name, create) {
  try { await create(); return true; }
  catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code) || process.env.BRIDGE_TEST_REQUIRE_HARDLINKS === "1") throw error;
    t.diagnostic(name + " creation denied. Run the owner link-capable check.");
    return false;
  }
}

test("linked destination names and linked parents cannot redirect publication", async t => {
  const root = await scratch(), outside = await scratch(), file = join(outside, "owner.txt");
  await writeFile(file, "owner");
  const put = target => publishFile(target, "new", sha("new"));
  const alias = join(root, "alias");
  if (await sample(t, "Directory link", () => symlink(outside, alias, process.platform === "win32" ? "junction" : "dir"))) {
    await assert.rejects(put(join(alias, "new.txt")));
    await assert.rejects(put(alias));
    assert.ok((await lstat(alias)).isSymbolicLink());
    await assert.rejects(readFile(join(outside, "new.txt")), {code:"ENOENT"});
  }
  const linked = join(root, "linked");
  if (await sample(t, "Hardlink", () => link(file, linked))) {
    await assert.rejects(put(linked));
    assert.equal((await lstat(linked, {bigint:true})).ino, (await lstat(file, {bigint:true})).ino);
    const stageRoot = await scratch();
    await assert.rejects(publishFile(join(stageRoot, "new"), "new", sha("new"), {authorize: async () => {
      const [stage] = await readdir(stageRoot);
      await link(join(stageRoot, stage), join(outside, "extra"));
    }}), /changed/);
    assert.deepEqual(await readdir(stageRoot), []);
    assert.equal(await readFile(join(outside, "extra"), "utf8"), "new");
  }
  assert.equal(await readFile(file, "utf8"), "owner");
  const occupied = join(root, "occupied");
  await mkdir(occupied);
  await assert.rejects(put(occupied));
  assert.ok((await lstat(occupied)).isDirectory());
});

test("Windows supervisor registration accepts only the fixed executable's local path syntax", () => {
  assert.equal(isWindowsJobSupervisorPath("C:\\Program Files\\Codex Bridge\\WindowsJobSupervisor.exe"), true);
  for (const path of ["WindowsJobSupervisor.exe", "C:WindowsJobSupervisor.exe", "C:/WindowsJobSupervisor.exe",
    "\\\\server\\share\\WindowsJobSupervisor.exe", "\\\\?\\C:\\WindowsJobSupervisor.exe",
    "C:\\owner\\..\\WindowsJobSupervisor.exe", "C:\\owner.\\WindowsJobSupervisor.exe", "C:\\owner\\\\WindowsJobSupervisor.exe",
    "C:\\CON.txt\\WindowsJobSupervisor.exe", "C:\\OWNE~1\\WindowsJobSupervisor.exe", "C:\\WindowsJobSupervisor.exe:stream",
    "C:\\WindowsJobSupervisor.exe\n", "C:\\Another.exe"]) {
    assert.equal(isWindowsJobSupervisorPath(path), false, JSON.stringify(path));
  }
});

const fakeLaunchId = "11".repeat(16), fakeJobId = "22".repeat(16), fakeStopId = "33".repeat(16);
const fakeBinding = { launchId: fakeLaunchId, jobId: fakeJobId, rootPid: 1234 };

// Synthetic wire bytes only. No supervisor, Windows job, or authenticated transport.
function fakeJobFrame(kind, { stopId, exitCode = 0 } = {}) {
  const frame = Buffer.alloc(64);
  frame[0] = 1;
  frame[1] = kind;
  Buffer.from(fakeLaunchId, "hex").copy(frame, 4);
  Buffer.from(fakeJobId, "hex").copy(frame, 20);
  if (stopId) Buffer.from(stopId, "hex").copy(frame, 36);
  frame.writeUInt32LE(fakeBinding.rootPid, 52);
  frame.writeUInt32LE(exitCode, 56);
  return frame;
}

test("synthetic Windows supervisor READY must match the launch and the exact frame shape", () => {
  const frame = fakeJobFrame(1);
  assert.equal(windowsJobFrameBytes, frame.length);
  assert.deepEqual(parseWindowsJobReady(frame, fakeLaunchId), fakeBinding);
  assert.equal(parseWindowsJobReady(frame, fakeStopId), null);
  assert.equal(parseWindowsJobReady(frame.subarray(0, -1), fakeLaunchId), null);
  assert.equal(parseWindowsJobReady(Buffer.concat([frame, frame]), fakeLaunchId), null);
  for (const [offset, value] of [[0, 2], [1, 3], [2, 1], [3, 1], [36, 1], [56, 1], [60, 1]]) {
    const invalid = Buffer.from(frame);
    invalid[offset] = value;
    assert.equal(parseWindowsJobReady(invalid, fakeLaunchId), null);
  }
  for (const [start, end] of [[20, 36], [52, 56]]) {
    assert.equal(parseWindowsJobReady(Buffer.from(frame).fill(0, start, end), fakeLaunchId), null);
  }
});

test("synthetic Windows supervisor terminal frames bind the original root, job and stop request", () => {
  const forced = fakeJobFrame(3, { stopId: fakeStopId, exitCode: 0xffffffff });
  const normal = fakeJobFrame(4, { exitCode: 23 });
  assert.deepEqual(encodeWindowsJobStop(fakeBinding, fakeStopId), fakeJobFrame(2, { stopId: fakeStopId }));
  assert.throws(() => encodeWindowsJobStop(fakeBinding, "0".repeat(32)), /token/);
  assert.throws(() => encodeWindowsJobStop({ ...fakeBinding, rootPid: 0 }, fakeStopId), /PID/);
  assert.deepEqual(parseWindowsJobExit(forced, fakeBinding, fakeStopId), { exitCode: 0xffffffff });
  assert.deepEqual(parseWindowsJobExit(normal, fakeBinding), { exitCode: 23 });
  assert.equal(parseWindowsJobExit(normal, fakeBinding, fakeStopId), null);
  assert.equal(parseWindowsJobExit(forced, fakeBinding), null);
  assert.equal(parseWindowsJobExit(forced, fakeBinding, fakeLaunchId), null);
  assert.equal(parseWindowsJobExit(forced, fakeBinding, "0".repeat(32)), null);
  for (const offset of [4, 20, 36, 52, 60]) {
    const invalid = Buffer.from(forced);
    invalid[offset] ^= 1;
    assert.equal(parseWindowsJobExit(invalid, fakeBinding, fakeStopId), null);
  }
});

test("forced shutdown uses the launched child and checks the scope it can confirm", {timeout: 10000}, async () => {
  const windows = process.platform === "win32";
  const child = spawn(process.execPath, ["-e", "process.send('ready'); setTimeout(() => process.exit(), 5000)"],
    {stdio:["ignore", "ignore", "ignore", "ipc"], detached: !windows, windowsHide:true});
  const exited = once(child, "exit");
  assert.deepEqual((await once(child, "message"))[0], "ready");
  assert.ok(child.pid);
  process.kill(child.pid, 0);
  assert.equal(await finishTree(child), !windows);
  const [code, signal] = await exited;
  assert.ok(signal === "SIGKILL" || (windows && code !== 0), "The fixture must stop before its normal exit.");
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  assert.throws(() => process.kill(child.pid, 0), {code:"ESRCH"});
  assert.equal(await finishTree(child), false);
});

if (process.platform === "win32") test("Windows forced shutdown stays unconfirmed despite fake receipts on synthetic child stdio", {timeout: 10000}, async t => {
  const root = await scratch(), release = join(root, "release");
  const fakeReceipt = fakeJobFrame(3, { stopId: fakeStopId });
  const descendant = `
    const {existsSync} = require("node:fs");
    setInterval(() => { if (existsSync(process.argv[1])) process.exit(); }, 25);
    setTimeout(() => process.exit(), 5000).unref();
    process.send(process.pid, () => process.disconnect());
  `;
  const parent = `
    const fakeReceipt = Buffer.from(process.argv[3], 'hex');
    process.stdout.write(fakeReceipt);
    process.stderr.write(fakeReceipt);
    const nested = require("node:child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2]],
      {stdio:["ignore", "ignore", "ignore", "ipc"], windowsHide:true});
    nested.once("message", pid => process.send(pid));
    setTimeout(() => process.exit(), 5000);
  `;
  const child = spawn(process.execPath, ["-e", parent, descendant, release, fakeReceipt.toString("hex")],
    {stdio:["ignore", "pipe", "pipe", "ipc"], windowsHide:true});
  const exited = once(child, "exit");
  const closed = once(child, "close");
  const stdout = [], stderr = [];
  child.stdout.on("data", chunk => stdout.push(chunk));
  child.stderr.on("data", chunk => stderr.push(chunk));
  t.after(() => writeFile(release, ""));
  const [pid] = await once(child, "message");
  assert.ok(Number.isInteger(pid) && pid > 0 && pid !== child.pid);
  process.kill(pid, 0);
  assert.equal(await finishTree(child), false);
  await exited;
  await closed;
  assert.deepEqual(Buffer.concat(stdout), fakeReceipt);
  assert.deepEqual(Buffer.concat(stderr), fakeReceipt);
  assert.throws(() => process.kill(child.pid, 0), {code:"ESRCH"});
  try {
    process.kill(pid, 0);
    t.diagnostic("Synthetic descendant remains alive after the parent exits. Releasing it explicitly.");
  } catch (error) {
    assert.equal(error.code, "ESRCH");
    t.diagnostic("Both observed synthetic PIDs exited after forced shutdown.");
    return;
  }
  await writeFile(release, "");
  for (let attempt = 0; attempt < 80; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await delay(25);
  }
  assert.fail("The synthetic descendant did not exit after its release signal.");
});
