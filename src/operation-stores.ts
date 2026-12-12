import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { installCompletionOutbox } from "./completion-outbox.js";

function isContention(error: unknown) {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primary = error.errcode & 0xff;
  return primary === 5 || primary === 6; // SQLITE_BUSY / SQLITE_LOCKED, including extended codes.
}

export async function retryStoreWrite<T>(write: () => T): Promise<T> {
  for (const wait of [50, 150, 450]) {
    try { return write(); }
    catch (error) {
      if (!isContention(error)) throw error;
      await delay(wait);
    }
  }
  return write();
}

// Keep the exact write in memory after the automatic retry budget. The durable live row
// keeps its capacity and ownership until an explicit status/result read can recover it.
export class CompletionWrites {
  private readonly pending = new Map<string, () => void>();

  async persist(id: string, write: () => void) {
    try { await retryStoreWrite(write); }
    catch (error) {
      this.pending.set(id, write);
      throw error;
    }
  }

  recover(id: string) {
    const write = this.pending.get(id);
    if (!write) return false;
    try { write(); }
    catch { return false; }
    this.pending.delete(id);
    return true;
  }

  has(id: string) { return this.pending.has(id); }
}

export function storeTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function openStore(path: string, schema: string, kind: "task" | "check", migrate?: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path, { timeout: 3000 });
  try {
    db.exec("PRAGMA foreign_keys=ON");
    storeTransaction(db, () => {
      db.exec(schema);
      migrate?.(db);
      installCompletionOutbox(db, kind);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openTaskStore(path: string) {
  return openStore(path, `
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, state TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, approved INTEGER,
      owner INTEGER, boot TEXT, event TEXT, spec TEXT NOT NULL, output TEXT, review TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_workspace ON tasks(workspace)
      WHERE state IN ('awaiting_approval', 'running', 'cancelling');
    CREATE TABLE IF NOT EXISTS task_checkpoints (
      task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, created INTEGER NOT NULL,
      checksum TEXT NOT NULL, snapshot TEXT NOT NULL, terminal INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_events (
      sequence INTEGER PRIMARY KEY, task_id TEXT NOT NULL, created INTEGER NOT NULL,
      event TEXT NOT NULL, session_id TEXT, runtime TEXT
    );
    CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id, sequence);
    CREATE TABLE IF NOT EXISTS start_requests (
      request_key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, task_id TEXT NOT NULL
    );
  `, "task");
}

export function openEngineeringStore(path: string) {
  return openStore(path, `
    CREATE TABLE IF NOT EXISTS direct_reservations(root TEXT PRIMARY KEY COLLATE NOCASE, task TEXT UNIQUE NOT NULL, owner INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS direct_journals(task TEXT PRIMARY KEY, root TEXT NOT NULL, baseline TEXT NOT NULL, receipt TEXT, restored INTEGER);
    CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, project TEXT, root TEXT, revision INTEGER,
      created INTEGER, updated INTEGER, closed INTEGER, head TEXT);
    CREATE TABLE IF NOT EXISTS revisions(workspace TEXT REFERENCES workspaces(id), revision INTEGER,
      files TEXT, actor TEXT, created INTEGER, task TEXT, PRIMARY KEY(workspace, revision));
    CREATE TABLE IF NOT EXISTS workspace_resource_revisions(workspace TEXT, revision INTEGER, path TEXT, baseline TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY(workspace,revision,path), FOREIGN KEY(workspace,revision) REFERENCES revisions(workspace,revision));
    CREATE TABLE IF NOT EXISTS patches(id TEXT PRIMARY KEY, workspace TEXT REFERENCES workspaces(id),
      revision INTEGER, payload TEXT, checksum TEXT, expires INTEGER, approved INTEGER, applied INTEGER);
    CREATE TABLE IF NOT EXISTS engineering_events(sequence INTEGER PRIMARY KEY, workspace TEXT REFERENCES workspaces(id),
      revision INTEGER, event TEXT, authorization TEXT, reference TEXT, checksum TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS project_operations(id TEXT PRIMARY KEY, workspace TEXT REFERENCES workspaces(id), root TEXT,
      revision INTEGER, checksum TEXT, base TEXT, edited TEXT, head TEXT, branch TEXT, description TEXT, dirty TEXT,
      state TEXT, pid INTEGER, commit_id TEXT, updated INTEGER);
    CREATE TABLE IF NOT EXISTS recovered_project_bytes(operation TEXT PRIMARY KEY REFERENCES project_operations(id), data TEXT, digest TEXT);
    CREATE TABLE IF NOT EXISTS check_runs(id TEXT PRIMARY KEY, project TEXT, root TEXT, workspace TEXT, spec TEXT,
      state TEXT, requested INTEGER, started INTEGER, finished INTEGER, pid INTEGER, cancelled INTEGER DEFAULT 0,
      result TEXT, stdout TEXT, stderr TEXT);
    CREATE TABLE IF NOT EXISTS git_actions(id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL,
      plan TEXT NOT NULL, checksum TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER,
      expires INTEGER NOT NULL, updated INTEGER NOT NULL, result TEXT);
    CREATE TABLE IF NOT EXISTS handoffs(task TEXT PRIMARY KEY, workspace TEXT REFERENCES workspaces(id), revision INTEGER);
    CREATE TABLE IF NOT EXISTS structural_operations(id TEXT PRIMARY KEY, project TEXT NOT NULL, root TEXT NOT NULL,
      checksum TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER, created INTEGER NOT NULL, result TEXT);
    CREATE TABLE IF NOT EXISTS structural_events(sequence INTEGER PRIMARY KEY, operation TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL, authorization TEXT);
  `, "check", connection => {
    if (!connection.prepare("PRAGMA table_info(structural_events)").all().some(column => column.name === "authorization")) {
      connection.exec("ALTER TABLE structural_events ADD COLUMN authorization TEXT");
    }
  });
}

export function expirePendingTasks(db: DatabaseSync, now: number, cutoff: number, id?: string) {
  const match = id === undefined ? "" : " AND id=?";
  db.prepare("UPDATE tasks SET state='expired', updated=? WHERE state='awaiting_approval' AND created < ?" + match)
    .run(now, cutoff, ...(id === undefined ? [] : [id]));
}

export function interruptTask(db: DatabaseSync, id: string, boot: string | null, owner: number | null, now: number) {
  return db.prepare(`
    UPDATE tasks SET state='interrupted', updated=?
    WHERE id=? AND boot IS ? AND owner IS ? AND state IN ('running','cancelling')
  `).run(now, id, boot, owner).changes;
}

export function cancelTask(db: DatabaseSync, id: string, state: "awaiting_approval" | "running", now: number) {
  return db.prepare("UPDATE tasks SET state=?, updated=? WHERE id=? AND state=?")
    .run(state === "running" ? "cancelling" : "cancelled", now, id, state).changes;
}

export function finishTask(db: DatabaseSync, id: string, boot: string, status: string, now: number, output: string, review: string | null) {
  return db.prepare(`
    UPDATE tasks SET state=?,updated=?,output=?,review=?
    WHERE id=? AND boot=? AND state IN ('running','cancelling')
  `).run(status, now, output, review, id, boot).changes;
}

export function writeTaskCheckpoint(db: DatabaseSync, id: string, boot: string, created: number, checksum: string,
  snapshot: string, terminal: boolean) {
  return db.prepare(`
    INSERT INTO task_checkpoints(task_id,revision,created,checksum,snapshot,terminal)
    SELECT id,1,?,?,?,? FROM tasks WHERE id=? AND boot=? AND state IN ('running','cancelling')
    ON CONFLICT(task_id) DO UPDATE SET revision=task_checkpoints.revision+(task_checkpoints.checksum<>excluded.checksum),
      created=excluded.created,checksum=excluded.checksum,snapshot=excluded.snapshot,terminal=excluded.terminal
    WHERE task_checkpoints.terminal=0 AND
      (task_checkpoints.checksum<>excluded.checksum OR excluded.terminal=1)
  `).run(created, checksum, snapshot, Number(terminal), id, boot).changes;
}

export function insertCheckRun(db: DatabaseSync, id: string, project: string, root: string, workspace: string | null,
  spec: string, state: string, requested: number, pid: number | null) {
  db.prepare("INSERT INTO check_runs(id,project,root,workspace,spec,state,requested,pid) VALUES(?,?,?,?,?,?,?,?)")
    .run(id, project, root, workspace, spec, state, requested, pid);
}

export function finishCheck(db: DatabaseSync, id: string, expected: { state: string; pid: number | null },
  status: string, finished: number, result: string, stdout = "", stderr = "") {
  return db.prepare(`
    UPDATE check_runs SET state=?,finished=?,pid=NULL,result=?,stdout=?,stderr=?
    WHERE id=? AND finished IS NULL AND state=? AND pid IS ?
      AND (state IN ('queued','queued_v2','running') OR (state='unavailable' AND ?='unavailable'))
  `).run(status, finished, result, stdout, stderr, id, expected.state, expected.pid, status).changes;
}

export function cancelCheckRun(db: DatabaseSync, id: string, now: number) {
  const check = db.prepare("SELECT state,pid FROM check_runs WHERE id=?").get(id) as
    { state: string; pid: number | null } | undefined;
  if (!check) return 0;
  if (check.state === "queued" || check.state === "queued_v2") {
    db.prepare("UPDATE check_runs SET cancelled=1 WHERE id=?").run(id);
    return finishCheck(db, id, check, "cancelled", now,
      JSON.stringify({ stage: "cancelled", reason: "Cancelled before execution." }));
  }
  db.prepare("UPDATE check_runs SET cancelled=1 WHERE id=? AND state='running'").run(id);
  return 0;
}

export function confirmCheckCleanup(db: DatabaseSync, id: string, expected: { finished: number | null; result: string | null },
  result: string) {
  db.prepare("UPDATE check_runs SET result=? WHERE id=? AND finished IS ? AND result IS ?")
    .run(result, id, expected.finished, expected.result);
}
