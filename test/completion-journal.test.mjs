import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const journalModule = new URL("../src/completion-journal.ts", import.meta.url);
const storesModule = new URL("../src/operation-stores.ts", import.meta.url);
const hook = registerHooks({ resolve(specifier, context, next) {
  const internal = (context.parentURL === journalModule.href && specifier === "./operation-stores.js") ||
    (context.parentURL === storesModule.href && specifier === "./completion-outbox.js");
  return next(internal ? specifier.replace(/\.js$/, ".ts") : specifier, context);
} });
const { CompletionJournal } = await import(journalModule);
const { CompletionWrites, finishCheck, finishTask, openEngineeringStore, openTaskStore, writeTaskCheckpoint } =
  await import(storesModule);
const { pruneCompletionOutbox } = await import("../src/completion-outbox.ts");
hook.deregister();

const fixtureKey = Buffer.alloc(32, 29);
const marker = "synthetic result marker for the private journal";
const hash = value => createHash("sha256").update(value).digest("hex");
const identitySchema = table => `
  CREATE TABLE ${table}(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    version INTEGER NOT NULL, kind TEXT NOT NULL, store_id TEXT NOT NULL) STRICT;
`;

function openJournal(db, fixture, key = fixtureKey) {
  // Exercise the caller's eligibility gate with a synthetic exclusion marker.
  return new CompletionJournal(db, fixture.kind, fixture.identity, key, intent =>
    (intent.kind === "task" ? [intent.output, intent.review] : [intent.result, intent.stdout, intent.stderr])
      .every(value => value === null || !value.includes("synthetic runner-private input")));
}

function fixture(t, kind) {
  const cache = process.env.XDG_CACHE_HOME || tmpdir();
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, "rc44-journal-"));
  const sourcePath = join(directory, "source.sqlite"), journalPath = join(directory, "journal.sqlite");
  const identity = randomUUID();
  const source = (kind === "task" ? openTaskStore : openEngineeringStore)(sourcePath);
  const journal = new DatabaseSync(journalPath);
  // The replay schema is disposable. The application's openers never install it.
  const table = kind === "task" ? "tasks" : "check_runs";
  source.exec(identitySchema("rc44_replay_source") + `
    ALTER TABLE ${table} ADD COLUMN completion_id TEXT;
    ALTER TABLE ${table} ADD COLUMN completion_owner INTEGER;
  `);
  source.prepare("INSERT INTO rc44_replay_source VALUES(1,1,?,?)").run(kind, identity);
  if (kind === "check") source.exec(`
    ALTER TABLE check_runs ADD COLUMN completion_boot TEXT;
    ALTER TABLE check_runs ADD COLUMN completion_attempt TEXT;
  `);
  journal.exec(identitySchema("rc44_journal_identity") + `
    CREATE TABLE rc44_intents(operation_id TEXT PRIMARY KEY NOT NULL,
      commit_id TEXT NOT NULL UNIQUE, sealed BLOB NOT NULL) STRICT;
  `);
  journal.prepare("INSERT INTO rc44_journal_identity VALUES(1,1,?,?)").run(kind, identity);
  const engineering = kind === "check" ? source : openEngineeringStore(join(directory, "holds.sqlite"));
  t.after(() => {
    if (engineering !== source) engineering.close();
    journal.close();
    source.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { kind, identity, directory, sourcePath, journalPath, source, journal, engineering };
}

function seed(f, owner, { uncertain = false, resources = false } = {}) {
  const id = randomUUID(), boot = randomUUID();
  const base = { kind: f.kind, id, owner, boot, finished: 12345 };
  f.engineering.prepare("INSERT INTO direct_reservations VALUES(?,?,?)").run("fixture-" + id, id, owner);
  if (f.kind === "check") {
    const attempt = randomUUID();
    f.source.prepare(`INSERT INTO check_runs(id, project, state, pid, completion_boot, completion_attempt)
      VALUES(?, 'alpha', 'running', ?, ?, ?)`).run(id, owner, boot, attempt);
    return { ...base, attempt, status: "failed",
      result: '{ "stage": "failed", "reason": "' + marker + '", "workerClosed": false, "cleanupPending": true }',
      stdout: "filtered stdout\n", stderr: "filtered stderr\n" };
  }
  f.source.prepare(`INSERT INTO tasks(id,workspace,state,created,updated,owner,boot,spec)
    VALUES(?,?,'running',1,1,?,?, '{"projectId":"alpha"}')`).run(id, id, owner, boot);
  if (uncertain) return { ...base, attempt: null, status: "failed", checkpoint: null, review: null,
    output: '{ "state": "failed", "error": "CODEX_TERMINATION_UNCONFIRMED" }' };
  const snapshot = JSON.stringify({ changes: [], omitted: 0, resources: resources ? [{ path: "asset.bin",
    before: { sha256: hash("before"), bytes: 6 }, after: { sha256: hash("after"), bytes: 5 } }] : [] });
  const checksum = hash(snapshot);
  writeTaskCheckpoint(f.source, id, boot, 7, checksum, snapshot, true);
  const receipt = resources ? { status: "unavailable", checkId: "typecheck" } :
    { status: "passed", checkId: "typecheck", checkRunId: randomUUID(),
    sourceHash: hash("source"), registrationHash: hash("registration"), checkpointChecksum: checksum };
  const status = resources ? "failed" : "completed";
  return { ...base, attempt: null, status, checkpoint: { revision: 1, checksum, terminal: true },
    output: '{ "state": "' + status + '", "summary": "' + marker + '", "registeredCheck": ' + JSON.stringify(receipt) + ' }',
    review: '{ "summary": "synthetic review" }' };
}

const events = db => db.prepare("SELECT project_id, cursor, operation_id, status, completed_at FROM rc44_events").all()
  .map(row => ({ ...row }));
const intentCount = f => f.journal.prepare("SELECT count(*) AS total FROM rc44_intents").get().total;
const row = (f, id) => f.source.prepare("SELECT * FROM " + (f.kind === "task" ? "tasks" : "check_runs") + " WHERE id=?").get(id);
const checkpoint = (f, id) => f.source.prepare("SELECT * FROM task_checkpoints WHERE task_id=?").get(id);

function startChild(f, mode, input) {
  const child = spawn(process.execPath, ["--preserve-symlinks", "--preserve-symlinks-main",
    fileURLToPath(import.meta.url), "fixture-child", f.kind, f.identity, f.sourcePath, f.journalPath, mode],
  { stdio: ["pipe", "pipe", "pipe"], cwd: f.directory, windowsHide: true });
  const finished = new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", value => { stdout += value; });
    child.stderr.setEncoding("utf8").on("data", value => { stderr += value; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.stdin.on("error", reject);
  });
  const data = input(child.pid);
  child.stdin.end(JSON.stringify(data));
  return { data, finished };
}

async function assertExit(child, code, stdout = "") {
  assert.deepEqual(await child.finished, { code, signal: null, stdout, stderr: "" });
}

async function childMain() {
  const [, , , kind, identity, sourcePath, journalPath, mode] = process.argv;
  process.stdin.setEncoding("utf8");
  let body = "";
  for await (const chunk of process.stdin) body += chunk;
  const intent = JSON.parse(body);
  if (mode === "before-seal") process.exit(81);
  const source = new DatabaseSync(sourcePath, { timeout: mode === "exhaust" ? 0 : 3000 });
  const db = new DatabaseSync(journalPath, { timeout: 3000 });
  const journal = openJournal(db, { kind, identity });
  if (mode === "exhaust" || mode === "seal") {
    assert.equal(journal.stage(intent), "sealed");
    assert.equal(journal.stage({ ...intent }), "sealed");
    assert.equal(journal.stage({ ...intent, finished: intent.finished + 1 }), "conflict");
    if (mode === "seal") process.exit(82);
    const writes = new CompletionWrites();
    await assert.rejects(writes.persist(intent.id, () => {
      if (kind === "task") finishTask(source, intent.id, intent.boot, intent.status, intent.finished, intent.output, intent.review);
      else finishCheck(source, intent.id, { state: "running", pid: intent.owner }, intent.status, intent.finished,
        intent.result, intent.stdout, intent.stderr);
    }), { code: "ERR_SQLITE_ERROR" });
    assert.equal(writes.has(intent.id), true);
    process.exit(83);
  }
  if (mode === "source-rollback") {
    source.function("crash", () => process.exit(84));
    source.exec("CREATE TEMP TRIGGER crash AFTER UPDATE OF completion_id ON tasks BEGIN SELECT crash(); END");
  }
  if (mode === "after-commit" || mode === "during-retire") {
    db.function("crash", () => process.exit(mode === "after-commit" ? 85 : 86));
    const timing = mode === "after-commit" ? "BEFORE" : "AFTER";
    db.exec(`CREATE TEMP TRIGGER crash ${timing} DELETE ON rc44_intents BEGIN SELECT crash(); END`);
  }
  // The parent has already waited for the owner process's exit.
  const result = journal.replay(source, intent.id, claim => claim.owner === intent.owner && claim.boot === intent.boot);
  source.close();
  db.close();
  process.stdout.write(result);
}

if (process.argv[2] === "fixture-child") {
  await childMain();
} else {
  for (const kind of ["task", "check"]) {
    test(`${kind} result survives terminal retry exhaustion and owner exit under a source writer lock`, async t => {
      const f = fixture(t, kind);
      const owner = startChild(f, "exhaust", pid => {
        const intent = seed(f, pid);
        f.source.exec("BEGIN IMMEDIATE");
        return intent;
      });
      await assertExit(owner, 83);
      const { id, status, finished } = owner.data;
      assert.equal(row(f, id).state, "running");
      assert.equal(intentCount(f), 1);
      const saved = kind === "task" ? checkpoint(f, id) : undefined;
      const held = f.engineering.prepare("SELECT * FROM direct_reservations").all();
      for (const name of readdirSync(f.directory).filter(value => value.startsWith("journal.sqlite"))) {
        assert.equal(readFileSync(join(f.directory, name)).includes(marker), false);
      }
      f.source.exec("ROLLBACK");
      await assertExit(startChild(f, "replay", () => owner.data), 0, "committed");
      const actual = row(f, id);
      assert.equal(actual.state, status);
      assert.equal(actual.completion_owner, owner.data.owner);
      if (kind === "task") {
        assert.equal(actual.updated, finished);
        assert.equal(actual.output, owner.data.output);
        assert.equal(actual.review, owner.data.review);
        assert.deepEqual(checkpoint(f, id), saved);
      } else {
        assert.equal(actual.finished, finished);
        assert.equal(actual.pid, null);
        assert.equal(actual.result, owner.data.result);
        assert.equal(actual.stdout, owner.data.stdout);
        assert.equal(actual.stderr, owner.data.stderr);
      }
      assert.deepEqual(f.engineering.prepare("SELECT * FROM direct_reservations").all(), held);
      assert.deepEqual(events(f.source), [{ project_id: "alpha", cursor: 1, operation_id: id, status, completed_at: finished }]);
      assert.equal(intentCount(f), 0);
      await assertExit(startChild(f, "replay", () => owner.data), 0, "empty");
      assert.equal(events(f.source).length, 1);
    });
  }

  test("exit before the seal leaves the existing checkpoint and live row", async t => {
    const f = fixture(t, "task");
    const owner = startChild(f, "before-seal", pid => seed(f, pid));
    await assertExit(owner, 81);
    await assertExit(startChild(f, "replay", () => owner.data), 0, "empty");
    assert.equal(row(f, owner.data.id).state, "running");
    assert.equal(checkpoint(f, owner.data.id).terminal, 1);
    assert.deepEqual(events(f.source), []);
  });

  test("trigger failure and process exit inside source transaction both recover the sealed outcome", async t => {
    const f = fixture(t, "task");
    const owner = startChild(f, "seal", pid => seed(f, pid, { uncertain: true }));
    await assertExit(owner, 82);
    const { id, output } = owner.data;
    const journal = openJournal(f.journal, f);
    f.source.exec(`CREATE TEMP TRIGGER reject_event BEFORE INSERT ON rc44_events
      BEGIN SELECT RAISE(ABORT, 'synthetic trigger failure'); END`);
    assert.equal(journal.replay(f.source, id, () => true), "pending");
    f.source.exec("DROP TRIGGER reject_event");
    await assertExit(startChild(f, "source-rollback", () => owner.data), 84);
    assert.equal(row(f, id).state, "running");
    assert.equal(row(f, id).completion_id, null);
    assert.deepEqual(events(f.source), []);
    assert.equal(intentCount(f), 1);
    await assertExit(startChild(f, "replay", () => owner.data), 0, "committed");
    assert.equal(row(f, id).output, output);
    assert.equal(checkpoint(f, id), undefined);
    assert.equal(f.engineering.prepare("SELECT owner FROM direct_reservations WHERE task=?").get(id).owner, owner.data.owner);
    assert.equal(events(f.source).length, 1);
  });

  test("source commit and retirement crashes preserve the first publication through cleanup and pruning", async t => {
    const f = fixture(t, "check");
    const owner = startChild(f, "seal", pid => seed(f, pid));
    await assertExit(owner, 82);
    const { id, result } = owner.data;
    await assertExit(startChild(f, "after-commit", () => owner.data), 85);
    const committed = row(f, id);
    assert.equal(committed.result, result);
    assert.match(committed.completion_id, /^[0-9a-f-]{36}$/);
    assert.equal(events(f.source).length, 1);
    assert.equal(intentCount(f), 1);
    const cleaned = '{ "stage": "failed", "workerClosed": false, "cleanupPending": false }';
    f.source.prepare("UPDATE check_runs SET result=? WHERE id=?").run(cleaned, id);
    pruneCompletionOutbox(f.source, "alpha", 8 * 86400000);
    await assertExit(startChild(f, "during-retire", () => owner.data), 86);
    assert.equal(intentCount(f), 1);
    const recoverers = [startChild(f, "replay", () => owner.data), startChild(f, "replay", () => owner.data)];
    const exits = await Promise.all(recoverers.map(child => child.finished));
    for (const exit of exits) assert.deepEqual({ ...exit, stdout: "" }, { code: 0, signal: null, stdout: "", stderr: "" });
    assert.ok(exits.some(exit => exit.stdout === "committed"));
    assert.ok(exits.every(exit => ["committed", "empty"].includes(exit.stdout)));
    assert.equal(intentCount(f), 0);
    assert.equal(row(f, id).completion_id, committed.completion_id);
    assert.equal(row(f, id).result, cleaned);
    assert.deepEqual(events(f.source), []);
    assert.equal(f.source.prepare("SELECT head FROM rc44_streams WHERE project_id='alpha'").get().head, 1);
  });

  test("later check recovery preserves the parent's saved unavailable receipt and complete resource references", async t => {
    const task = fixture(t, "task");
    const check = fixture(t, "check");
    const checkOwner = startChild(check, "seal", pid => seed(check, pid));
    await assertExit(checkOwner, 82);
    const taskOwner = startChild(task, "seal", pid => {
      const intent = seed(task, pid, { resources: true });
      const outcome = JSON.parse(intent.output);
      outcome.registeredCheck.checkRunId = checkOwner.data.id;
      return { ...intent, output: JSON.stringify(outcome) };
    });
    await assertExit(taskOwner, 82);
    const { id } = taskOwner.data;
    const saved = checkpoint(task, id);
    assert.equal(JSON.parse(saved.snapshot).resources.length, 1);
    await assertExit(startChild(task, "replay", () => taskOwner.data), 0, "committed");
    const published = row(task, id);
    assert.equal(published.output, taskOwner.data.output);
    assert.equal(JSON.parse(published.output).registeredCheck.status, "unavailable");
    await assertExit(startChild(check, "replay", () => checkOwner.data), 0, "committed");
    assert.deepEqual(row(task, id), published);
    assert.deepEqual(checkpoint(task, id), saved);
    assert.equal(events(task.source).length, 1);
  });

  test("journal faults and a stale task checkpoint never authorize publication", async t => {
    const f = fixture(t, "task");
    const owner = startChild(f, "seal", pid => seed(f, pid));
    await assertExit(owner, 82);
    const { id } = owner.data;
    const journal = openJournal(f.journal, f);
    const inactive = () => true;
    assert.equal(journal.replay(f.source, id, () => false), "pending");
    f.source.exec("PRAGMA synchronous=OFF");
    assert.equal(journal.replay(f.source, id, inactive), "pending");
    f.source.exec("PRAGMA synchronous=FULL");
    const lock = new DatabaseSync(f.journalPath);
    try {
      lock.exec("BEGIN EXCLUSIVE");
      assert.equal(journal.replay(f.source, id, inactive), "pending");
    } finally { lock.close(); }
    assert.throws(() => openJournal(f.source, f), /^Error: Completion journal unavailable\.$/);
    f.journal.exec("UPDATE rc44_journal_identity SET version=2");
    assert.equal(journal.replay(f.source, id, inactive), "pending");
    f.journal.exec("UPDATE rc44_journal_identity SET version=1");
    assert.equal(openJournal(f.journal, f, Buffer.alloc(32)).replay(f.source, id, inactive), "pending");
    const saved = checkpoint(f, id);
    f.source.prepare("UPDATE task_checkpoints SET snapshot='changed bytes' WHERE task_id=?").run(id);
    assert.equal(journal.replay(f.source, id, inactive), "conflict");
    f.source.prepare("UPDATE task_checkpoints SET snapshot=? WHERE task_id=?").run(saved.snapshot, id);
    f.source.prepare("UPDATE task_checkpoints SET revision=revision+1 WHERE task_id=?").run(id);
    assert.equal(journal.replay(f.source, id, inactive), "conflict");
    f.journal.prepare("UPDATE rc44_intents SET sealed=zeroblob(length(sealed))").run();
    assert.equal(journal.replay(f.source, id, inactive), "pending");
    assert.equal(row(f, id).state, "running");
    assert.equal(intentCount(f), 1);
    assert.deepEqual(events(f.source), []);
  });

  test("check replay rejects a stale boot, reused PID with a new attempt, and another terminal result", async t => {
    const f = fixture(t, "check");
    const owner = startChild(f, "seal", pid => seed(f, pid));
    await assertExit(owner, 82);
    const { id, boot, attempt } = owner.data;
    const journal = openJournal(f.journal, f);
    f.source.prepare("UPDATE check_runs SET completion_boot=? WHERE id=?").run(randomUUID(), id);
    assert.equal(journal.replay(f.source, id, () => true), "conflict");
    f.source.prepare("UPDATE check_runs SET completion_boot=?, completion_attempt=? WHERE id=?").run(boot, randomUUID(), id);
    assert.equal(journal.replay(f.source, id, () => true), "conflict");
    f.source.prepare("UPDATE check_runs SET completion_attempt=? WHERE id=?").run(attempt, id);
    finishCheck(f.source, id, { state: "running", pid: owner.data.owner }, "unavailable", 12346, '{"stage":"unavailable"}');
    assert.equal(journal.replay(f.source, id, () => true), "conflict");
    assert.equal(row(f, id).result, '{"stage":"unavailable"}');
    assert.equal(events(f.source).length, 1);
    assert.equal(intentCount(f), 1);
  });

  test("staging refuses invalid receipt bindings and result fields outside the host policy", t => {
    const f = fixture(t, "task");
    const intent = seed(f, process.pid);
    const journal = openJournal(f.journal, f);
    assert.equal(journal.stage({ ...intent, checkpoint: { ...intent.checkpoint, terminal: false } }), "pending");
    assert.equal(journal.stage({ ...intent, review: '{"data":"synthetic runner-private input"}' }), "pending");
    assert.equal(journal.stage({ ...intent, owner: process.pid + 1 }), "pending");
    assert.equal(intentCount(f), 0);
    assert.deepEqual(events(f.source), []);
  });
}
