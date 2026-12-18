import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { completionFeed, installCompletionOutbox, pruneCompletionOutbox } from "../src/completion-outbox.ts";

const alpha = { consumerId: "consumer-a", projectId: "alpha" };
const beta = { consumerId: "consumer-b", projectId: "beta" };
const allowed = (consumer, project) =>
  (consumer === "consumer-a" || consumer === "consumer-c") && project === "alpha" ||
  consumer === "consumer-b" && project === "beta";

function fixture(t, kind) {
  const task = kind === "task";
  const cache = process.env.XDG_CACHE_HOME || tmpdir();
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, "rc44-"));
  const file = join(directory, "fixture.sqlite");
  const connections = [];
  function open(path = file) {
    const db = new DatabaseSync(path);
    connections.push(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const db = open();
  db.exec(task
    ? "CREATE TABLE tasks(id TEXT PRIMARY KEY, spec TEXT, state TEXT NOT NULL, updated INTEGER NOT NULL, output TEXT)"
    : "CREATE TABLE check_runs(id TEXT PRIMARY KEY, project TEXT, state TEXT, finished INTEGER, result TEXT, stdout TEXT, stderr TEXT)");
  function start(projectId = "alpha", state = task ? "running" : "queued_v2", finished = null) {
    const id = randomUUID();
    if (task) db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?, NULL)")
      .run(id, JSON.stringify({ projectId, root: "private-path", prompt: "private-prompt" }), state, finished ?? 1);
    else db.prepare("INSERT INTO check_runs VALUES (?, ?, ?, ?, NULL, NULL, NULL)").run(id, projectId, state, finished);
    return id;
  }
  function finish(id, status, time = 10) {
    db.prepare(task
      ? "UPDATE tasks SET state=?,updated=?,output='private output' WHERE id=?"
      : "UPDATE check_runs SET state=?,finished=?,result='private result',stdout='private stdout',stderr='private stderr' WHERE id=?")
      .run(status, time, id);
  }
  return { db, open, start, finish, effectFile: join(directory, "consumer.sqlite") };
}

test("task terminal writes and outbox rows commit or roll back together", async t => {
  const { db, open, start, finish } = fixture(t, "task");
  const historical = start();
  finish(historical, "completed");
  installCompletionOutbox(db, "task");
  installCompletionOutbox(db, "task");
  const feed = completionFeed(open(), allowed);
  const id = start();
  db.exec("BEGIN IMMEDIATE");
  finish(id, "completed");
  assert.deepEqual((await feed.poll(alpha)).events, []);
  db.exec("ROLLBACK");
  assert.equal(db.prepare("SELECT state FROM tasks WHERE id=?").get(id).state, "running");
  assert.deepEqual((await feed.poll(alpha)).events, []);

  const invalid = start("private/path");
  assert.throws(() => finish(invalid, "completed"), /Invalid RC44 completion identity/);
  assert.equal(db.prepare("SELECT state FROM tasks WHERE id=?").get(invalid).state, "running");
  finish(id, "completed");
  finish(id, "completed", 11);
  const interrupted = start("alpha", "cancelling");
  const cancelled = start("alpha", "awaiting_approval");
  const expired = start("alpha", "awaiting_approval");
  finish(interrupted, "interrupted");
  finish(cancelled, "cancelled");
  finish(expired, "expired");
  assert.deepEqual((await feed.poll(alpha)).events, [
    { cursor: 1, operationId: id, status: "completed", completedAt: 10 },
    { cursor: 2, operationId: interrupted, status: "interrupted", completedAt: 10 },
    { cursor: 3, operationId: cancelled, status: "cancelled", completedAt: 10 },
    { cursor: 4, operationId: expired, status: "expired", completedAt: 10 },
  ]);
});

test("check completion includes immediate unavailability, cleanup and cancellation", async t => {
  const { db, open, start, finish } = fixture(t, "check");
  installCompletionOutbox(db, "check");
  const feed = completionFeed(open(), allowed);
  const unavailable = start("alpha", "unavailable");
  assert.deepEqual((await feed.poll(alpha)).events, []);
  finish(unavailable, "unavailable");
  finish(unavailable, "unavailable", 20);
  const cancelled = start();
  finish(cancelled, "cancelled");
  const timeout = start("alpha", "running");
  db.prepare("UPDATE check_runs SET result='private cleanup' WHERE id=?").run(timeout);
  assert.equal((await feed.poll(alpha)).events.length, 2);
  finish(timeout, "timed_out");
  const completed = start("alpha", "completed", 21);
  assert.deepEqual((await feed.poll(alpha)).events, [
    { cursor: 1, operationId: unavailable, status: "unavailable", completedAt: 10 },
    { cursor: 2, operationId: cancelled, status: "cancelled", completedAt: 10 },
    { cursor: 3, operationId: timeout, status: "timed_out", completedAt: 10 },
    { cursor: 4, operationId: completed, status: "completed", completedAt: 21 },
  ]);
});

test("authorization and durable ACKs isolate projects and consumers across reconnects", async t => {
  const { db, open, start, finish, effectFile } = fixture(t, "task");
  installCompletionOutbox(db, "task");
  const first = start();
  const other = start("beta");
  finish(first, "failed");
  finish(other, "completed");
  finish(start(), "completed");
  let connection = open();
  let feed = completionFeed(connection, allowed);
  const denied = { ...alpha, projectId: "beta" };
  await assert.rejects(feed.poll(denied), /scope denied/);
  await assert.rejects(completionFeed(open(), async () => true).poll(alpha), /scope denied/);
  assert.throws(() => feed.ack(denied, 1), /scope denied/);
  assert.throws(() => feed.reconcile(denied, 0), /scope denied/);
  assert.deepEqual((await feed.poll(beta)).events.map(e => [e.cursor, e.operationId]), [[1, other]]);
  const event = (await feed.poll(alpha, 1)).events[0];
  assert.equal(event.operationId, first);
  assert.throws(() => feed.ack(alpha, 2), /next retained/);

  let effects = open(effectFile);
  effects.exec("CREATE TABLE effects(id TEXT PRIMARY KEY)");
  assert.equal(effects.prepare("INSERT OR IGNORE INTO effects VALUES (?)").run(event.operationId).changes, 1);
  effects.close();
  connection.close();
  db.close();
  // The consumer persisted its effect and disconnected before acknowledging.
  connection = open();
  effects = open(effectFile);
  feed = completionFeed(connection, allowed);
  const replay = (await feed.poll(alpha, 1)).events[0];
  assert.deepEqual(replay, event);
  assert.equal(effects.prepare("INSERT OR IGNORE INTO effects VALUES (?)").run(replay.operationId).changes, 0);
  assert.equal(feed.ack(alpha, replay.cursor), 1);
  assert.equal(feed.ack(alpha, replay.cursor), 1);
  connection.close();
  feed = completionFeed(open(), allowed);
  assert.equal((await feed.poll(alpha)).events[0].cursor, 2);
  assert.equal((await feed.poll({ ...alpha, consumerId: "consumer-c" })).events[0].cursor, 1);
  assert.equal((await feed.poll(beta)).cursor, 0);
});

test("retention preserves cursor order and requires explicit reconciliation after expiry", async t => {
  const { db, open, start, finish } = fixture(t, "task");
  installCompletionOutbox(db, "task");
  const feed = completionFeed(open(), allowed);
  const week = 7 * 24 * 60 * 60 * 1000;
  finish(start(), "completed", 10);
  finish(start(), "completed", 30);
  finish(start(), "completed", 11); // A clock regression does not create a retained cursor gap.
  finish(start("beta"), "completed", 10);
  assert.equal(pruneCompletionOutbox(db, "alpha", week + 20), 1);
  assert.deepEqual(await feed.poll(alpha), { cursor: 0, retainedAfter: 1, expired: true, events: [] });
  assert.throws(() => feed.ack(alpha, 1), /expired/);
  assert.throws(() => feed.reconcile(alpha, 2), /boundary changed/);
  assert.equal(feed.reconcile(alpha, 1), 1);
  assert.deepEqual((await feed.poll(alpha)).events.map(e => e.cursor), [2, 3]);
  assert.equal((await feed.poll(beta)).events.length, 1);
  assert.equal(feed.ack(alpha, 2), 2);
  assert.equal(feed.reconcile(alpha, 1), 2);
  assert.equal(pruneCompletionOutbox(db, "alpha", week + 30), 3);
  assert.equal(feed.ack(alpha, 2), 2);
  assert.equal(feed.reconcile(alpha, 3), 3);
  finish(start(), "completed", week + 40);
  assert.equal((await feed.poll(alpha)).events[0].cursor, 4);
});

test("polling observes another connection and enforces limits, timeout, cancellation and revocation", async t => {
  const { db, open, start, finish } = fixture(t, "check");
  installCompletionOutbox(db, "check");
  let granted = true;
  const feed = completionFeed(open(), (consumer, project) => granted && allowed(consumer, project));
  await assert.rejects(feed.poll(alpha, 51), /bounds/);
  await assert.rejects(feed.poll(alpha, 1, 15001), /bounds/);
  assert.deepEqual((await feed.poll(alpha, 1, 15)).events, []);
  const waiting = feed.poll(alpha, 1, 1000);
  const id = start();
  finish(id, "completed");
  assert.equal((await waiting).events[0].operationId, id);
  feed.ack(alpha, 1);
  const controller = new AbortController();
  const aborted = feed.poll(alpha, 1, 1000, controller.signal);
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  const revoked = feed.poll(alpha, 1, 1000);
  granted = false;
  await assert.rejects(revoked, /scope denied/);
});
