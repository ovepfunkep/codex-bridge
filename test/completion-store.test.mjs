import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  inNotificationQuietHours, notificationReader, notificationSettings, playWindowsNotification,
  startWindowsTaskNotifications, testWindowsNotification, windowsNotificationCommand,
} from "../src/completion-outbox.ts";

const storeModule = new URL("../src/operation-stores.ts", import.meta.url);
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === storeModule.href && specifier === "./completion-outbox.js") {
    return next("./completion-outbox.ts", context);
  }
  return next(specifier, context);
} });
const {
  cancelCheckRun, cancelTask, CompletionWrites, confirmCheckCleanup, expirePendingTasks, finishCheck, finishTask, insertCheckRun,
  interruptTask, openEngineeringStore, openTaskStore, storeTransaction, writeTaskCheckpoint,
} = await import(storeModule).finally(() => hook.deregister());

function fixture(t, kind, beforeOpen) {
  const cache = process.env.XDG_CACHE_HOME || tmpdir();
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, "rc44-store-"));
  const path = join(directory, kind === "task" ? "tasks.sqlite" : "engineering.sqlite");
  const connections = [];
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connect = (options = {}, databasePath = path) => {
    const connection = new DatabaseSync(databasePath, options);
    connections.push(connection);
    return connection;
  };
  const open = () => {
    const db = (kind === "task" ? openTaskStore : openEngineeringStore)(path);
    connections.push(db);
    return db;
  };
  if (beforeOpen) return { db: connect(), open, directory };
  const db = open();
  const observer = connect({ readOnly: true });
  const close = connection => {
    connection.close();
    connections.splice(connections.indexOf(connection), 1);
  };
  return { db, observer, directory, connect, open, close };
}

function events(db) {
  return db.prepare("SELECT project_id, cursor, operation_id, status, completed_at FROM rc44_events ORDER BY cursor")
    .all().map(row => ({ ...row }));
}

function event(cursor, id, status, completedAt) {
  return { project_id: "alpha", cursor, operation_id: id, status, completed_at: completedAt };
}

function seedTask(db, state, { boot = null, owner = null, created = 10, kind = "ask" } = {}) {
  const id = randomUUID();
  db.prepare("INSERT INTO tasks(id,workspace,state,created,updated,boot,owner,spec) VALUES(?,?,?,?,?,?,?,?)")
    .run(id, randomUUID(), state, created, created, boot, owner, JSON.stringify({ projectId: "alpha", kind, prompt: "private" }));
  return id;
}

function seedCheck(db, directory, state, pid = null) {
  const id = randomUUID();
  insertCheckRun(db, id, "alpha", directory, null, JSON.stringify({ checkId: "typecheck" }), state, 10, pid);
  return id;
}

function blockOutboxWrite(db) {
  db.exec(`CREATE TEMP TRIGGER fail_completion BEFORE INSERT ON rc44_events
    BEGIN SELECT RAISE(ABORT, 'fixture rejected completion'); END;`);
}

test("Windows cues follow committed terminal results and final edit checkpoints", t => {
  const { db, observer, directory, connect } = fixture(t, "task");
  const receipts = connect({}, join(directory, "notifications.sqlite"));
  const settings = notificationSettings({ quietHours: false });
  const read = notificationReader(observer, receipts, 100);
  const id = seedTask(db, "running", { boot: "owner", kind: "edit" });
  const lock = connect();
  const output = JSON.stringify({ answer: "C:\\private\\file", codexElapsedMs: 42 });
  assert.equal(read("alpha", 106, settings), undefined);
  writeTaskCheckpoint(db, id, "owner", 101, "partial", "private", false);
  assert.equal(read("alpha", 106, settings), undefined);
  writeTaskCheckpoint(db, id, "owner", 102, "final", "private", true);
  assert.equal(read("alpha", 106, settings), undefined);
  lock.exec("BEGIN IMMEDIATE");
  finishTask(lock, id, "owner", "completed", 103, output, null);
  assert.equal(read("alpha", 106, settings), undefined);
  lock.exec("COMMIT");
  assert.equal(read("alpha", 106, settings), "Asterisk");
  assert.equal(read("alpha", 106, settings), undefined);

  const premature = seedTask(db, "running", { boot: "owner", kind: "edit" });
  finishTask(db, premature, "owner", "completed", 104, output, null);
  assert.equal(read("alpha", 106, settings), undefined);

  for (const [error, sound] of [
    ["CODEX_DID_NOT_COMPLETE", "Hand"],
    ["CODEX_USAGE_OR_RATE_LIMIT_REPORTED", "Exclamation"],
    ["CODEX_TERMINATION_UNCONFIRMED", "Question"],
  ]) {
    const attempt = seedTask(db, "running", { boot: "owner" });
    finishTask(db, attempt, "owner", "failed", 105, JSON.stringify({ error, errorDetail: "private" }), null);
    assert.equal(read("alpha", 106, settings), sound);
  }
  const interrupted = seedTask(db, "running", { boot: "owner" });
  interruptTask(db, interrupted, "owner", null, 106);
  assert.equal(read("alpha", 106, settings), undefined);
});

test("local sound receipts survive reopening, suppress history and keep fresh retry attempts", t => {
  const { db, observer, directory, connect, close } = fixture(t, "task");
  const path = join(directory, "notifications.sqlite");
  const settings = notificationSettings({ quietHours: false, cues: { success: "Beep" } });
  const finish = time => {
    const id = seedTask(db, "running", { boot: "owner" });
    finishTask(db, id, "owner", "completed", time, "{}", null);
  };
  finish(90);
  finish(101);
  const receipts = connect({ timeout: 0 }, path);
  const read = notificationReader(observer, receipts, 100);
  const other = connect({ timeout: 0 }, path);
  const concurrent = notificationReader(observer, other, 102);
  other.exec("BEGIN IMMEDIATE");
  assert.throws(() => read("alpha", 102, settings), { errcode: 5 });
  // Receipt contention has no effect on finishing a task.
  finish(102);
  other.exec("ROLLBACK");
  assert.equal(read("alpha", 103, settings), "Beep");
  assert.equal(concurrent("alpha", 103, settings), "Beep");
  close(receipts);
  close(other);

  finish(104);
  finish(40_001);
  const reopened = connect({}, path);
  const resumed = notificationReader(observer, reopened, 40_002);
  assert.equal(resumed("alpha", 40_002, settings), "Beep");
  assert.equal(resumed("alpha", 40_002, settings), undefined);
});

test("quiet hours cover midnight, suppress replay, and can be disabled", t => {
  const at = (day, hour, minute) => new Date(2026, 11, day, hour, minute);
  const settings = notificationSettings();
  for (const [time, quiet] of [
    [at(10, 21, 59), false], [at(10, 22, 0), true], [at(11, 0, 0), true],
    [at(11, 6, 59), true], [at(11, 7, 0), false],
  ]) assert.equal(inNotificationQuietHours(settings.quietHours, time), quiet);
  assert.equal(inNotificationQuietHours(notificationSettings({ quietHours: false }).quietHours, at(11, 0, 0)), false);
  assert.equal(inNotificationQuietHours(notificationSettings({ quietHours: { start: "12:00", end: "14:00" } }).quietHours,
    at(11, 13, 0)), true);
  assert.throws(() => notificationSettings({ quietHours: { start: "25:00" } }));
  assert.throws(() => notificationSettings({ cues: { success: "Asterisk; Invoke-Expression" } }));
  const { db, observer } = fixture(t, "task");
  const receipts = new DatabaseSync(":memory:");
  t.after(() => receipts.close());
  const read = notificationReader(observer, receipts, Number(at(10, 0, 0)));
  finishTask(db, seedTask(db, "running", { boot: "owner" }), "owner", "completed",
    Number(at(11, 7, 0)) - 500, "{}", null);
  assert.equal(read("alpha", Number(at(11, 7, 0)), settings), undefined);
  assert.equal(read("alpha", Number(at(11, 7, 0)), notificationSettings({ quietHours: false })), undefined);
  finishTask(db, seedTask(db, "running", { boot: "owner" }), "owner", "completed", Number(at(11, 7, 0)), "{}", null);
  assert.equal(read("alpha", Number(at(11, 7, 0)), notificationSettings({ cues: { success: false } })), undefined);
  finishTask(db, seedTask(db, "running", { boot: "owner" }), "owner", "completed", Number(at(11, 7, 0)), "{}", null);
  assert.equal(read("alpha", Number(at(11, 7, 0)), notificationSettings({ sound: false })), undefined);
});

test("sound launcher uses a fixed sanitized command with bounds and fails quietly", async t => {
  assert.equal(windowsNotificationCommand("linux", "C:\\Windows", "Beep"), undefined);
  assert.equal(windowsNotificationCommand("win32", "relative", "Beep"), undefined);
  assert.equal(windowsNotificationCommand("win32", "C:\\Windows", "Beep; exit"), undefined);
  const command = windowsNotificationCommand("win32", "C:\\Windows", "Asterisk");
  const script = Buffer.from(command.args.at(-1), "base64").toString("utf16le");
  assert.match(script, /UserInteractive.*SessionId.*exit 2/);
  assert.match(script, /SystemSounds\]::Asterisk\.Play\(\)/);
  assert.deepEqual(Object.keys(command.options.env), ["SystemRoot", "WINDIR"]);
  assert.equal(command.options.timeout, 8000);
  assert.equal(command.options.maxBuffer, 4096);
  assert.equal(command.options.windowsHide, true);
  assert.equal(await testWindowsNotification("constructor"), false);
  assert.equal(await playWindowsNotification("Asterisk", AbortSignal.abort()), false);
  if (process.platform !== "win32") {
    assert.equal(await testWindowsNotification("success"), false);
    const stop = startWindowsTaskNotifications("unused", () => assert.fail("non-Windows dispatch"));
    stop();
    return;
  }
  const old = process.env.SystemRoot;
  t.after(() => { if (old === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = old; });
  const { directory } = fixture(t, "task");
  process.env.SystemRoot = join(directory, "missing");
  assert.equal(await testWindowsNotification("success"), false);
  process.env.SystemRoot = old ?? "C:\\Windows";

  // Use a real child that never plays audio. Shorten the production deadline for the fixture.
  const actualExecFile = childProcess.execFile;
  const launch = t.mock.method(childProcess, "execFile", (_file, _args, options, done) =>
    actualExecFile(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"],
      { ...options, cwd: directory, env: process.env, timeout: 250 }, done));
  syncBuiltinESMExports();
  try {
    assert.equal(await testWindowsNotification("success"), false);
    assert.equal(launch.mock.calls[0].result.killed, true);
    const stop = new AbortController();
    const pending = playWindowsNotification("Asterisk", stop.signal);
    stop.abort();
    assert.equal(await pending, false);
    assert.equal(launch.mock.calls[1].result.killed, true);
  } finally {
    launch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("terminal task persistence retries a separate writer lock with the same checkpoint and result", async t => {
  const { db, observer, connect } = fixture(t, "task");
  db.exec("PRAGMA busy_timeout=0");
  const lock = connect();
  const writes = new CompletionWrites();
  const id = seedTask(db, "running", { boot: "current", owner: process.pid });
  writeTaskCheckpoint(db, id, "current", 19, "snapshot-hash", "snapshot", true);
  const output = JSON.stringify({ registeredCheck: { checkpointChecksum: "snapshot-hash" } });
  const current = observer.prepare("SELECT state, updated, owner, boot, output FROM tasks WHERE id=?");
  const checkpoint = observer.prepare("SELECT revision, checksum, snapshot, terminal FROM task_checkpoints WHERE task_id=?");

  lock.exec("BEGIN IMMEDIATE");
  let attempts = 0;
  const pending = writes.persist(id, () => {
    attempts++;
    finishTask(db, id, "current", "completed", 20, output, null);
  });
  assert.equal(attempts, 1);
  assert.deepEqual({ ...current.get(id) }, { state: "running", updated: 10, owner: process.pid, boot: "current", output: null });
  assert.deepEqual(events(observer), []);
  lock.exec("COMMIT");
  await pending;
  assert.equal(attempts, 2);
  assert.equal(current.get(id).output, output);
  assert.deepEqual({ ...checkpoint.get(id) }, { revision: 1, checksum: "snapshot-hash", snapshot: "snapshot", terminal: 1 });
  assert.deepEqual(events(observer), [event(1, id, "completed", 20)]);
});

test("exhausted check persistence retains its running slot and recovers the exact finish on demand", async t => {
  const { db, observer, connect, directory } = fixture(t, "check");
  db.exec("PRAGMA busy_timeout=0");
  const lock = connect();
  const writes = new CompletionWrites();
  const id = seedCheck(db, directory, "running", process.pid);
  const result = JSON.stringify({ exitCode: 0, sourceChanged: false });
  const current = observer.prepare("SELECT state, pid, finished, result, stdout, stderr FROM check_runs WHERE id=?");

  lock.exec("BEGIN IMMEDIATE");
  let attempts = 0;
  await assert.rejects(writes.persist(id, () => {
    attempts++;
    finishCheck(db, id, { state: "running", pid: process.pid }, "completed", 20, result, "out", "err");
  }), { errcode: 5 });
  assert.equal(attempts, 4);
  assert.equal(writes.has(id), true);
  assert.equal(writes.recover(id), false);
  assert.deepEqual({ ...current.get(id) }, { state: "running", pid: process.pid, finished: null, result: null, stdout: null, stderr: null });
  assert.deepEqual(events(observer), []);
  lock.exec("COMMIT");
  assert.equal(writes.recover(id), true);
  assert.equal(writes.has(id), false);
  assert.deepEqual({ ...current.get(id) }, { state: "completed", pid: null, finished: 20, result, stdout: "out", stderr: "err" });
  assert.deepEqual(events(observer), [event(1, id, "completed", 20)]);
  assert.equal(writes.recover(id), false);
});

test("after retry exhaustion a reopened store has the terminal checkpoint but no task completion intent", async t => {
  const { db, observer, connect, close, open } = fixture(t, "task");
  db.exec("PRAGMA busy_timeout=0");
  const lock = connect();
  const writes = new CompletionWrites();
  const boot = "original-boot", owner = process.pid;
  const id = seedTask(db, "running", { boot, owner });
  const snapshot = JSON.stringify({ changes: [{ path: "allowed.txt", before: null, after: "synthetic checkpoint bytes\n" }], omitted: 0 });
  const checksum = createHash("sha256").update(snapshot).digest("hex");
  const output = JSON.stringify({ registeredCheck: { status: "passed", checkpointChecksum: checksum }, message: "synthetic result" });
  const review = JSON.stringify({ message: "synthetic review" });
  writeTaskCheckpoint(db, id, boot, 19, checksum, snapshot, true);

  lock.exec("BEGIN IMMEDIATE");
  await assert.rejects(writes.persist(id, () => {
    finishTask(db, id, boot, "completed", 20, output, review);
  }), { errcode: 5 });
  assert.equal(writes.has(id), true);
  assert.deepEqual(events(observer), []);
  lock.exec("ROLLBACK");
  close(db);

  // Model restart by opening the same on-disk database with a fresh in-memory retry map.
  const reopened = open();
  const current = reopened.prepare("SELECT state, boot, owner, output, review FROM tasks WHERE id=?");
  const checkpoint = reopened.prepare("SELECT revision, created, checksum, snapshot, terminal FROM task_checkpoints WHERE task_id=?");
  const saved = { revision: 1, created: 19, checksum, snapshot, terminal: 1 };
  assert.equal(new CompletionWrites().recover(id), false);
  assert.deepEqual({ ...current.get(id) }, { state: "running", boot, owner, output: null, review: null });
  assert.deepEqual({ ...checkpoint.get(id) }, saved);

  // Exercise the guarded fallback that lookup calls only after determining owner loss.
  assert.equal(Number(interruptTask(reopened, id, boot, owner, 21)), 1);
  assert.deepEqual({ ...current.get(id) }, { state: "interrupted", boot, owner, output: null, review: null });
  assert.deepEqual({ ...checkpoint.get(id) }, saved);
  assert.deepEqual(events(observer), [event(1, id, "interrupted", 21)]);
});

test("a stale checkpoint writer cannot revise a saved checkpoint or insert one after interruption", t => {
  const { db, observer } = fixture(t, "task");
  const owner = { boot: "current", owner: process.pid };
  const id = seedTask(db, "running", owner);
  const empty = seedTask(db, "running", owner);
  const checkpoint = observer.prepare("SELECT revision, checksum, snapshot, terminal FROM task_checkpoints WHERE task_id=?");
  assert.equal(Number(writeTaskCheckpoint(db, id, "stale", 18, "stale", "stale", false)), 0);
  assert.equal(Number(writeTaskCheckpoint(db, id, owner.boot, 19, "saved", "saved", false)), 1);
  interruptTask(db, id, owner.boot, owner.owner, 20);
  interruptTask(db, empty, owner.boot, owner.owner, 21);
  assert.equal(Number(writeTaskCheckpoint(db, id, owner.boot, 22, "late", "late", true)), 0);
  assert.equal(Number(writeTaskCheckpoint(db, empty, owner.boot, 22, "late", "late", true)), 0);
  assert.deepEqual({ ...checkpoint.get(id) }, { revision: 1, checksum: "saved", snapshot: "saved", terminal: 0 });
  assert.equal(checkpoint.get(empty), undefined);
});

test("pre-RC44 task activation preserves queued, legacy live and historical rows", t => {
  const { db: legacy, open } = fixture(t, "task", true);
  legacy.exec(`CREATE TABLE tasks (
    id TEXT PRIMARY KEY, workspace TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL,
    updated INTEGER NOT NULL, approved INTEGER, owner INTEGER, boot TEXT, event TEXT,
    spec TEXT NOT NULL, output TEXT, review TEXT
  )`);
  const queued = seedTask(legacy, "awaiting_approval");
  const running = seedTask(legacy, "running");
  const terminal = seedTask(legacy, "completed");
  legacy.prepare("UPDATE tasks SET id='historical-id',spec='historical format' WHERE id=?").run(terminal);
  const rows = () => legacy.prepare("SELECT * FROM tasks ORDER BY rowid").all();
  const before = rows();
  const setSpec = legacy.prepare("UPDATE tasks SET spec=? WHERE id=?");
  for (const spec of ["invalid json", '{"projectId":"Alpha"}', '{"projectId":"alpha","projectId":"beta"}']) {
    setSpec.run(spec, queued);
    const invalidRows = rows();
    assert.throws(open, /RC44 activation blocked: invalid live task row/);
    assert.deepEqual(rows(), invalidRows);
    assert.deepEqual(legacy.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'rc44_%' OR name='task_checkpoints'").all(), []);
  }
  setSpec.run(before[0].spec, queued); // Restore the disposable fixture locally.
  const db = open();
  assert.deepEqual(rows(), before);
  assert.deepEqual(events(db), []);
  expirePendingTasks(db, 20, 15);
  interruptTask(db, running, null, null, 21);
  assert.deepEqual(events(db), [event(1, queued, "expired", 20), event(2, running, "interrupted", 21)]);
  assert.equal(legacy.prepare("SELECT spec FROM tasks WHERE id='historical-id'").get().spec, "historical format");
});

test("pre-RC44 check activation rolls back schema migration on malformed live rows", t => {
  const { db: legacy, open, directory } = fixture(t, "check", true);
  legacy.exec(`
    CREATE TABLE structural_events(sequence INTEGER PRIMARY KEY, operation TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL);
    INSERT INTO structural_events VALUES(1,'old-operation','applied',10);
    CREATE TABLE check_runs(id TEXT PRIMARY KEY, project TEXT, root TEXT, workspace TEXT, spec TEXT,
      state TEXT, requested INTEGER, started INTEGER, finished INTEGER, pid INTEGER, cancelled INTEGER DEFAULT 0,
      result TEXT, stdout TEXT, stderr TEXT);
  `);
  const queued = seedCheck(legacy, directory, "queued");
  const current = seedCheck(legacy, directory, "queued_v2");
  const running = seedCheck(legacy, directory, "running", 12345);
  const terminal = seedCheck(legacy, directory, "completed");
  legacy.prepare("UPDATE check_runs SET project=NULL,finished=15,result='legacy bytes' WHERE id=?").run(terminal);
  const rows = () => legacy.prepare("SELECT * FROM check_runs ORDER BY rowid").all();
  const before = rows();
  const columns = () => legacy.prepare("PRAGMA table_info(structural_events)").all().map(row => row.name);
  const oldColumns = columns();
  const update = legacy.prepare("UPDATE check_runs SET id=?,project=?,finished=? WHERE id=?");

  for (const [id, project, finished] of [["bad-id", "alpha", null], [queued, "Alpha", null], [queued, "alpha", 16]]) {
    update.run(id, project, finished, queued);
    const invalidRows = rows();
    assert.throws(open, /RC44 activation blocked: invalid live check row/);
    assert.deepEqual(rows(), invalidRows);
    assert.deepEqual(columns(), oldColumns);
    assert.deepEqual(legacy.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'rc44_%' OR name='workspaces'").all(), []);
    update.run(queued, "alpha", null, id);
  }

  const db = open();
  assert.deepEqual(rows(), before);
  assert.deepEqual(columns(), [...oldColumns, "authorization"]);
  assert.deepEqual({ ...legacy.prepare("SELECT * FROM structural_events").get() },
    { sequence: 1, operation: "old-operation", state: "applied", created: 10, authorization: null });
  assert.deepEqual(events(db), []);
  assert.throws(() => finishCheck(db, running, { state: "running", pid: 12345 }, "completed", 1.5, "{}"),
    /Invalid RC44 completion timestamp/);
  assert.deepEqual(rows(), before);
  storeTransaction(db, () => cancelCheckRun(db, queued, 20));
  storeTransaction(db, () => cancelCheckRun(db, current, 21));
  finishCheck(db, running, { state: "running", pid: 12345 }, "unavailable", 22, "{}");
  assert.deepEqual(events(db), [event(1, queued, "cancelled", 20), event(2, current, "cancelled", 21),
    event(3, running, "unavailable", 22)]);
});

test("the first owned task finish preserves the exact result, review and timestamp", t => {
  const { db, observer } = fixture(t, "task");
  const id = seedTask(db, "running", { boot: "current" });
  const receipt = { checkId: "typecheck", status: "passed", checkRunId: randomUUID(), sourceHash: "source", registrationHash: "registration",
    exitCode: 0, checkpointChecksum: "checkpoint" };
  const output = JSON.stringify({ state: "completed", registeredCheck: receipt });
  const review = JSON.stringify({ private: "review" });
  const task = db.prepare("SELECT state, updated, output, review FROM tasks WHERE id=?");

  assert.equal(Number(finishTask(db, id, "stale", "failed", 19, "stale", null)), 0);
  assert.equal(Number(cancelTask(db, id, "running", 19)), 1);
  assert.equal(task.get(id).state, "cancelling");
  assert.deepEqual(events(observer), []);
  assert.equal(Number(finishTask(db, id, "current", "completed", 20, output, review)), 1);
  assert.equal(Number(finishTask(db, id, "current", "failed", 21, "repeat", null)), 0);
  assert.deepEqual({ ...task.get(id) }, { state: "completed", updated: 20, output, review });
  assert.deepEqual(events(observer), [event(1, id, "completed", 20)]);
});

test("task pre-start cancellation, expiry and interruption each persist one completion", t => {
  const { db, observer } = fixture(t, "task");
  const cancelled = seedTask(db, "awaiting_approval");
  const expired = seedTask(db, "awaiting_approval");
  const bulkExpired = seedTask(db, "awaiting_approval");
  const pending = seedTask(db, "awaiting_approval", { created: 31 });
  const interrupted = seedTask(db, "cancelling", { boot: "lost", owner: 12345 });
  const legacy = seedTask(db, "running");
  const state = db.prepare("SELECT state FROM tasks WHERE id=?");

  cancelTask(db, cancelled, "awaiting_approval", 20);
  cancelTask(db, cancelled, "awaiting_approval", 21);
  expirePendingTasks(db, 22, 30, expired);
  expirePendingTasks(db, 23, 30);
  assert.equal(state.get(pending).state, "awaiting_approval");
  interruptTask(db, interrupted, "wrong", 12345, 24);
  interruptTask(db, interrupted, "lost", 12346, 24);
  assert.equal(state.get(interrupted).state, "cancelling");
  interruptTask(db, interrupted, "lost", 12345, 25);
  interruptTask(db, legacy, null, null, 26);
  assert.equal(Number(finishTask(db, interrupted, "lost", "completed", 27, "stale", null)), 0);
  assert.equal(state.get(interrupted).state, "interrupted");
  assert.equal(state.get(legacy).state, "interrupted");
  assert.deepEqual(events(observer), [event(1, cancelled, "cancelled", 20), event(2, expired, "expired", 22),
    event(3, bulkExpired, "expired", 23), event(4, interrupted, "interrupted", 25), event(5, legacy, "interrupted", 26)]);
});

test("task transition rolls back with its event on transaction abort and outbox write failure", t => {
  const { db, observer } = fixture(t, "task");
  const id = seedTask(db, "running", { boot: "current" });
  const row = observer.prepare("SELECT state, updated, output FROM tasks WHERE id=?");
  assert.throws(() => storeTransaction(db, () => {
    finishTask(db, id, "current", "completed", 20, "private", null);
    assert.deepEqual(events(db), [event(1, id, "completed", 20)]);
    assert.deepEqual(events(observer), []);
    throw Error("fixture rollback");
  }), /fixture rollback/);
  assert.deepEqual({ ...row.get(id) }, { state: "running", updated: 10, output: null });
  assert.deepEqual(events(observer), []);

  blockOutboxWrite(db);
  assert.throws(() => finishTask(db, id, "current", "completed", 21, "private", null), /fixture rejected completion/);
  assert.deepEqual({ ...row.get(id) }, { state: "running", updated: 10, output: null });
  assert.deepEqual(events(observer), []);
  db.exec("DROP TRIGGER fail_completion");
  finishTask(db, id, "current", "completed", 22, "private", null);
  assert.deepEqual(events(observer), [event(1, id, "completed", 22)]);
});

test("check finish rejects stale workers and records the first persisted finish timestamp", t => {
  const { db, observer, directory } = fixture(t, "check");
  const id = seedCheck(db, directory, "running", 12345);
  const result = JSON.stringify({ exitCode: 0, workerClosed: true, sourceChanged: false, containerCleanupConfirmed: false });
  const row = db.prepare("SELECT state, finished, pid, result, stdout, stderr FROM check_runs WHERE id=?");
  assert.equal(Number(finishCheck(db, id, { state: "running", pid: 12346 }, "failed", 19, "{}")), 0);
  assert.deepEqual(events(observer), []);
  assert.equal(Number(finishCheck(db, id, { state: "running", pid: 12345 }, "completed", 20, result, "private stdout", "private stderr")), 1);
  assert.equal(Number(finishCheck(db, id, { state: "running", pid: 12345 }, "unavailable", 21, "{}")), 0);
  assert.deepEqual({ ...row.get(id) }, { state: "completed", finished: 20, pid: null, result,
    stdout: "private stdout", stderr: "private stderr" });
  const cleaned = JSON.stringify({ ...JSON.parse(result), containerCleanupConfirmed: true, cleanupPending: false });
  confirmCheckCleanup(db, id, { finished: 19, result }, "stale");
  assert.equal(row.get(id).result, result);
  confirmCheckCleanup(db, id, { finished: 20, result }, cleaned);
  confirmCheckCleanup(db, id, { finished: 20, result }, "repeat");
  assert.equal(row.get(id).result, cleaned);
  assert.equal(row.get(id).finished, 20);

  const unavailable = storeTransaction(db, () => {
    const check = seedCheck(db, directory, "unavailable");
    assert.deepEqual(events(db), [event(1, id, "completed", 20)]);
    assert.equal(Number(finishCheck(db, check, { state: "unavailable", pid: null }, "unavailable", 32, "{}")), 1);
    assert.deepEqual(events(observer), [event(1, id, "completed", 20)]);
    return check;
  });
  assert.equal(row.get(unavailable).finished, 32);
  assert.equal(Number(finishCheck(db, unavailable, { state: "unavailable", pid: null }, "unavailable", 33, "{}")), 0);

  const interrupted = seedCheck(db, directory, "running", 12347);
  const owner = { state: "running", pid: 12347 };
  const recovery = JSON.stringify({ stage: "unavailable", workerClosed: false });
  assert.equal(Number(finishCheck(db, interrupted, owner, "unavailable", 34, recovery)), 1);
  assert.equal(Number(finishCheck(db, interrupted, owner, "completed", 35, result)), 0);
  assert.equal(row.get(interrupted).result, recovery);
  assert.deepEqual(events(observer), [event(1, id, "completed", 20), event(2, unavailable, "unavailable", 32),
    event(3, interrupted, "unavailable", 34)]);
});

test("check completion, queued cancellation and immediate unavailable enqueue roll back with outbox errors", t => {
  const { db, observer, directory } = fixture(t, "check");
  const id = seedCheck(db, directory, "queued_v2");
  const running = seedCheck(db, directory, "running", 12345);
  const row = observer.prepare("SELECT state, cancelled, finished FROM check_runs WHERE id=?");
  blockOutboxWrite(db);
  const owner = { state: "running", pid: 12345 };
  assert.throws(() => finishCheck(db, running, owner, "completed", 19, "{}"), /fixture rejected completion/);
  assert.deepEqual({ ...row.get(running) }, { state: "running", cancelled: 0, finished: null });
  assert.throws(() => storeTransaction(db, () => cancelCheckRun(db, id, 20)), /fixture rejected completion/);
  assert.deepEqual({ ...row.get(id) }, { state: "queued_v2", cancelled: 0, finished: null });
  assert.throws(() => storeTransaction(db, () => {
    const unavailable = seedCheck(db, directory, "unavailable");
    finishCheck(db, unavailable, { state: "unavailable", pid: null }, "unavailable", 21, "{}");
  }), /fixture rejected completion/);
  assert.equal(observer.prepare("SELECT count(*) AS count FROM check_runs").get().count, 2);
  assert.deepEqual(events(observer), []);

  db.exec("DROP TRIGGER fail_completion");
  storeTransaction(db, () => cancelCheckRun(db, id, 22));
  storeTransaction(db, () => cancelCheckRun(db, id, 23));
  finishCheck(db, running, owner, "completed", 24, "{}");
  assert.deepEqual({ ...row.get(id) }, { state: "cancelled", cancelled: 1, finished: 22 });
  assert.deepEqual(events(observer), [event(1, id, "cancelled", 22), event(2, running, "completed", 24)]);
});
