import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

type Store = "task" | "check";
type Status = "completed" | "failed" | "cancelled" | "timed_out" | "expired" | "interrupted" | "unavailable";
type Scope = Readonly<{ consumerId: string; projectId: string }>;
type Authorize = (consumerId: string, projectId: string) => boolean;

export type CompletionEvent = { cursor: number; operationId: string; status: Status; completedAt: number };
type Page = { cursor: number; retainedAfter: number; expired: boolean; events: CompletionEvent[] };
const maxWaitMs = 15_000;
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const projectPattern = /^[a-z][a-z0-9-]{0,47}$/;
const consumerPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
let waiters = 0;

function transaction<T>(db: DatabaseSync, mode: "DEFERRED" | "IMMEDIATE", run: () => T): T {
  db.exec("BEGIN " + mode);
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const validProject = (value: string) => `typeof(${value}) = 'text' AND instr(${value}, char(0)) = 0
  AND length(${value}) BETWEEN 1 AND 48 AND ${value} GLOB '[a-z]*' AND ${value} NOT GLOB '*[^a-z0-9-]*'`;
const validId = (value: string) => `typeof(${value}) = 'text' AND instr(${value}, char(0)) = 0
  AND length(${value}) = 36 AND substr(${value}, 9, 1) = '-' AND substr(${value}, 14, 1) = '-'
  AND substr(${value}, 19, 1) = '-' AND substr(${value}, 24, 1) = '-'
  AND length(replace(${value}, '-', '')) = 32 AND ${value} NOT GLOB '*[^0-9a-f-]*'`;

/** Validate and install after creating the source table, using the caller's migration transaction if present. */
export function installCompletionOutbox(db: DatabaseSync, store: Store) {
  const task = store === "task";
  const table = task ? "tasks" : "check_runs";
  const time = task ? "updated" : "finished";
  // Duplicate keys can resolve to different projects in SQLite and JSON.parse.
  const projectOf = (prefix: string) => task
    ? `(CASE WHEN json_valid(${prefix}spec) THEN
      CASE WHEN (SELECT count(*) FROM json_each(${prefix}spec) WHERE key = 'projectId') = 1
        THEN json_extract(${prefix}spec, '$.projectId') END END)`
    : `${prefix}project`;
  const project = projectOf("NEW.");
  const terminal = task
    ? "'completed','failed','cancelled','timed_out','expired','interrupted'"
    : "'completed','failed','cancelled','timed_out','unavailable'";
  const ready = (row: "NEW" | "OLD") => `${row}.state IN (${terminal}) AND ${row}.${time} IS NOT NULL`;
  const record = `
    SELECT RAISE(ABORT, 'Invalid RC44 completion identity')
      WHERE (${validId("NEW.id")} AND ${validProject(project)}) IS NOT TRUE;
    SELECT RAISE(ABORT, 'Invalid RC44 completion timestamp')
      WHERE typeof(NEW.${time}) <> 'integer' OR NEW.${time} NOT BETWEEN -8640000000000000 AND 8640000000000000;
    INSERT INTO rc44_streams(project_id, head, retained_after) VALUES(${project}, 1, 0)
      ON CONFLICT(project_id) DO UPDATE SET head = head + 1;
    INSERT INTO rc44_events(project_id, cursor, operation_id, status, completed_at)
      SELECT project_id, head, NEW.id, NEW.state, NEW.${time}
      FROM rc44_streams WHERE project_id = ${project};
  `;
  const install = () => {
    // Historical terminal rows are outside the feed. A legacy check queued/running with
    // a finish timestamp cannot complete through the guarded writer.
    const invalid = db.prepare(`
      SELECT CAST(rowid AS TEXT) AS source_row FROM ${table}
      WHERE ${task ? "state IN ('awaiting_approval','running','cancelling')"
        : "(state IN ('queued','queued_v2','running') OR (state='unavailable' AND finished IS NULL))"}
        AND ((${validId("id")} AND ${validProject(projectOf(""))}) IS NOT TRUE
          ${task ? "" : "OR finished IS NOT NULL"})
      LIMIT 1
    `).get();
    if (invalid) {
      throw new Error(`RC44 activation blocked: invalid live ${store} row ${invalid.source_row}. Inspect the source database locally.`);
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS rc44_streams (
      project_id TEXT PRIMARY KEY NOT NULL CHECK(
        ${validProject("project_id")}
      ),
      head INTEGER NOT NULL CHECK(head BETWEEN 1 AND 9007199254740991),
      retained_after INTEGER NOT NULL CHECK(retained_after BETWEEN 0 AND head)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rc44_events (
      project_id TEXT NOT NULL, cursor INTEGER NOT NULL,
      operation_id TEXT NOT NULL UNIQUE CHECK(
        ${validId("operation_id")}
      ),
      status TEXT NOT NULL, completed_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, cursor)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rc44_consumers (
      project_id TEXT NOT NULL, consumer_id TEXT NOT NULL, cursor INTEGER NOT NULL,
      PRIMARY KEY(project_id, consumer_id)
    ) STRICT;
    DROP TRIGGER IF EXISTS rc44_completion_insert;
    DROP TRIGGER IF EXISTS rc44_completion_update;
    CREATE TRIGGER rc44_completion_insert AFTER INSERT ON ${table}
      WHEN ${ready("NEW")} BEGIN ${record} END;
    CREATE TRIGGER rc44_completion_update AFTER UPDATE OF state, ${time} ON ${table}
      WHEN ${ready("NEW")} AND (${ready("OLD")}) IS NOT TRUE BEGIN ${record} END;
    `);
  };
  if (db.isTransaction) install();
  else transaction(db, "IMMEDIATE", install);
}

/** Maintenance for a trusted caller. Delete only an expired prefix and record its boundary atomically. */
export function pruneCompletionOutbox(db: DatabaseSync, projectId: string, now = Date.now()) {
  if (!projectPattern.test(projectId) || !Number.isSafeInteger(now)) throw new Error("Invalid completion retention input.");
  return transaction(db, "IMMEDIATE", () => {
    const stream = db.prepare(`
      SELECT coalesce((
        SELECT cursor - 1 FROM rc44_events
        WHERE project_id = ? AND completed_at > ? ORDER BY cursor LIMIT 1
      ), head) AS boundary FROM rc44_streams WHERE project_id = ?
    `).get(projectId, now - retentionMs, projectId);
    if (!stream) return 0;
    const boundary = Number(stream.boundary);
    db.prepare("DELETE FROM rc44_events WHERE project_id = ? AND cursor <= ?").run(projectId, boundary);
    db.prepare("UPDATE rc44_streams SET retained_after = ? WHERE project_id = ?").run(boundary, projectId);
    return boundary;
  });
}

/** Use a dedicated connection with timeout 0. The host supplies a synchronous, current grant check. */
export function completionFeed(db: DatabaseSync, authorize: Authorize) {
  if (Number(db.prepare("PRAGMA busy_timeout").get()?.timeout) !== 0) {
    throw new Error("Completion feed requires a nonblocking SQLite connection.");
  }
  const readCursor = db.prepare("SELECT cursor FROM rc44_consumers WHERE project_id = ? AND consumer_id = ?");
  const readFloor = db.prepare("SELECT retained_after FROM rc44_streams WHERE project_id = ?");
  const readEvents = db.prepare(`
    SELECT cursor, operation_id AS operationId, status, completed_at AS completedAt
    FROM rc44_events WHERE project_id = ? AND cursor > ? ORDER BY cursor LIMIT ?
  `);
  const setCursor = db.prepare(`
    INSERT INTO rc44_consumers(project_id, consumer_id, cursor) VALUES(?, ?, ?)
    ON CONFLICT(project_id, consumer_id) DO UPDATE SET cursor = excluded.cursor
  `);
  const cursorFor = (project: string, consumer: string) => Number(readCursor.get(project, consumer)?.cursor ?? 0);
  const floorFor = (project: string) => Number(readFloor.get(project)?.retained_after ?? 0);
  function requireGrant(consumer: string, project: string) {
    if (!consumerPattern.test(consumer) || !projectPattern.test(project) || authorize(consumer, project) !== true) {
      throw new Error("Completion scope denied.");
    }
  }

  return {
    async poll({ consumerId, projectId }: Scope, limit = 50, waitMs = 0, signal?: AbortSignal): Promise<Page> {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
          !Number.isInteger(waitMs) || waitMs < 0 || waitMs > maxWaitMs) {
        throw new Error("Invalid completion poll bounds.");
      }
      if (waitMs && waiters >= 64) throw new Error("Too many concurrent completion waits.");
      if (waitMs) waiters++;
      const deadline = performance.now() + waitMs;
      try {
        for (;;) {
          signal?.throwIfAborted();
          requireGrant(consumerId, projectId);
          const page = transaction(db, "DEFERRED", () => {
            const cursor = cursorFor(projectId, consumerId);
            const retainedAfter = floorFor(projectId);
            const expired = cursor < retainedAfter;
            const events = expired ? [] : (readEvents.all(projectId, cursor, limit) as CompletionEvent[])
              .map(event => ({ ...event }));
            return { cursor, retainedAfter, expired, events };
          });
          const remaining = deadline - performance.now();
          if (page.expired || page.events.length || remaining <= 0) return page;
          await delay(Math.min(250, remaining), undefined, { signal });
        }
      } finally {
        if (waitMs) waiters--;
      }
    },

    ack({ consumerId, projectId }: Scope, cursor: number) {
      requireGrant(consumerId, projectId);
      if (!Number.isSafeInteger(cursor) || cursor < 1) throw new Error("Invalid completion cursor.");
      return transaction(db, "IMMEDIATE", () => {
        const current = cursorFor(projectId, consumerId);
        if (cursor <= current) return current;
        if (current < floorFor(projectId)) throw new Error("Completion cursor expired.");
        if (cursor !== current + 1 || readEvents.get(projectId, current, 1)?.cursor !== cursor) {
          throw new Error("ACK requires the next retained completion.");
        }
        setCursor.run(projectId, consumerId, cursor);
        return cursor;
      });
    },

    /** Call only after reconciling terminal records through the floor returned by poll. */
    reconcile({ consumerId, projectId }: Scope, retainedAfter: number) {
      requireGrant(consumerId, projectId);
      return transaction(db, "IMMEDIATE", () => {
        if (retainedAfter !== floorFor(projectId)) throw new Error("Completion retention boundary changed.");
        const current = cursorFor(projectId, consumerId);
        if (current >= retainedAfter) return current;
        setCursor.run(projectId, consumerId, retainedAfter);
        return retainedAfter;
      });
    },
  };
}

const systemSounds = ["Asterisk", "Beep", "Exclamation", "Hand", "Question"] as const;
type SystemSound = typeof systemSounds[number];
const defaultCues = { success: "Asterisk", failure: "Hand", quota: "Exclamation", intervention: "Question" } as const;
type Cue = keyof typeof defaultCues;
const freshForMs = 30_000;

export function notificationSettings(value: unknown = {}) {
  const record = (input: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => !keys.includes(key))) throw new Error("Invalid notification settings.");
    return input as Record<string, unknown>;
  };
  const settings = record(value, ["sound", "quietHours", "cues"]);
  const quiet = settings.quietHours === false ? false : record(settings.quietHours ?? {}, ["start", "end"]);
  const overrides = record(settings.cues ?? {}, Object.keys(defaultCues));
  const cues: Record<Cue, SystemSound | false> = { ...defaultCues };
  for (const [cue, sound] of Object.entries(overrides)) {
    if (sound !== false && !systemSounds.includes(sound as SystemSound)) throw new Error("Invalid notification sound.");
    cues[cue as Cue] = sound as SystemSound | false;
  }
  const minutes = (clock: unknown): number => {
    if (typeof clock !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock)) throw new Error("Invalid quiet hours.");
    return Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  };
  if (settings.sound !== undefined && typeof settings.sound !== "boolean") throw new Error("Invalid sound switch.");
  const quietHours: false | { start: number; end: number } = quiet && { start: minutes(quiet.start ?? "22:00"), end: minutes(quiet.end ?? "07:00") };
  if (quietHours && quietHours.start === quietHours.end) throw new Error("Quiet hours require distinct endpoints.");
  return { sound: settings.sound ?? true, quietHours, cues };
}

export function inNotificationQuietHours(quiet: ReturnType<typeof notificationSettings>["quietHours"], date: Date) {
  if (!quiet) return false;
  const time = date.getHours() * 60 + date.getMinutes();
  return quiet.start < quiet.end ? time >= quiet.start && time < quiet.end : time >= quiet.start || time < quiet.end;
}

// Keep delivery writes in a separate database. A claim survives reconnects and concurrent
// hosts, and a crash between claim and playback can lose a cue without replaying it.
export function notificationReader(source: DatabaseSync, receipts: DatabaseSync, started: number) {
  receipts.exec(`
    CREATE TABLE IF NOT EXISTS notification_start (id INTEGER PRIMARY KEY, since INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_cursors (project TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
  `);
  receipts.prepare("INSERT OR IGNORE INTO notification_start VALUES(1, ?)").run(started);
  const since = Number(receipts.prepare("SELECT since FROM notification_start WHERE id=1").get()?.since);
  const streams = source.prepare("SELECT head, retained_after FROM rc44_streams WHERE project_id=?");
  const cursor = receipts.prepare("SELECT cursor FROM notification_cursors WHERE project=?");
  const claim = receipts.prepare(`
    INSERT INTO notification_cursors VALUES(?, ?)
    ON CONFLICT(project) DO UPDATE SET cursor=excluded.cursor WHERE excluded.cursor > notification_cursors.cursor
  `);
  const read = source.prepare(`
    SELECT event.cursor, event.completed_at,
      CASE
        WHEN task.output IS NULL OR NOT json_valid(task.output) OR NOT json_valid(task.spec) THEN NULL
        WHEN task.state <> event.status OR task.updated <> event.completed_at THEN NULL
        WHEN event.status='failed' AND json_extract(task.output,'$.error')='CODEX_TERMINATION_UNCONFIRMED'
          THEN 'intervention'
        WHEN json_extract(task.spec,'$.kind')='edit' AND
          (event.status='completed' OR json_extract(task.output,'$.codexElapsedMs') IS NOT NULL) AND
          (coalesce(checkpoint.terminal,0)<>1 OR checkpoint.created>event.completed_at) THEN NULL
        WHEN event.status='completed' THEN 'success'
        WHEN event.status='failed' AND json_extract(task.output,'$.error')='CODEX_USAGE_OR_RATE_LIMIT_REPORTED'
          THEN 'quota'
        WHEN event.status IN ('failed','timed_out') THEN 'failure'
      END AS cue
    FROM rc44_events event
    JOIN tasks task ON task.id=event.operation_id
    LEFT JOIN task_checkpoints checkpoint ON checkpoint.task_id=task.id
    WHERE event.project_id=? AND event.cursor>? AND event.cursor<=? ORDER BY event.cursor LIMIT 32
  `);
  return (project: string, now: number, settings: ReturnType<typeof notificationSettings>) => {
    const stream = streams.get(project);
    if (!stream) return;
    const head = Number(stream.head);
    const after = Math.max(Number(cursor.get(project)?.cursor ?? 0), Number(stream.retained_after), head - 32);
    let consumed = after;
    let sound: SystemSound | false = false;
    for (const event of read.all(project, after, head)) {
      consumed = Number(event.cursor);
      const completed = Number(event.completed_at);
      if (!settings.sound || !event.cue || completed < Math.max(since, now - freshForMs) || completed > now ||
          inNotificationQuietHours(settings.quietHours, new Date(completed)) ||
          inNotificationQuietHours(settings.quietHours, new Date(now))) continue;
      sound = settings.cues[event.cue as Cue];
      if (sound) break;
    }
    if (consumed > after && claim.run(project, consumed).changes && sound) return sound;
  };
}

export function windowsNotificationCommand(platform: NodeJS.Platform, root: string | undefined, sound: unknown) {
  if (platform !== "win32" || !root || !/^[a-z]:\\[^\r\n]*$/i.test(root) ||
      !systemSounds.includes(sound as SystemSound)) return;
  const script = "$ErrorActionPreference='Stop';" +
    "if (![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { exit 2 };" +
    `[System.Media.SystemSounds]::${sound}.Play(); [Threading.Thread]::Sleep(1500)`;
  return { file: join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    options: { windowsHide: true, cwd: root, env: { SystemRoot: root, WINDIR: root }, timeout: 8000, maxBuffer: 4096 } };
}

export function playWindowsNotification(sound: SystemSound, signal?: AbortSignal) {
  const command = windowsNotificationCommand(process.platform, process.env.SystemRoot, sound);
  return new Promise<boolean>(resolve => {
    if (!command || signal?.aborted) return resolve(false);
    try { execFile(command.file, command.args, { ...command.options, signal }, error => resolve(!error)); }
    catch { resolve(false); }
  });
}

export function testWindowsNotification(cue: string | undefined) {
  return cue && Object.hasOwn(defaultCues, cue)
    ? playWindowsNotification(defaultCues[cue as Cue]) : Promise.resolve(false);
}

/** Runs only in the Bridge host launched by the interactive Windows tunnel. */
export function startWindowsTaskNotifications(root: string, getProjects: () => Promise<string[]>) {
  if (process.platform !== "win32" || process.env.CODEX_BRIDGE_INTERACTIVE_NOTIFICATIONS !== "1") return () => {};
  const started = Date.now();
  const abort = new AbortController();
  let source: DatabaseSync | undefined, receipts: DatabaseSync | undefined;
  let read: ReturnType<typeof notificationReader> | undefined;
  let position = 0, busy = false;
  const config = async () => {
    const path = join(root, "windows-notifications.json");
    const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!file) return notificationSettings();
    if (!file.isFile() || file.size > 4096) throw new Error("Invalid notification settings file.");
    return notificationSettings(JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")));
  };
  const settings = config().catch(() => undefined);
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const options = await settings;
      if (!options?.sound) return;
      const projects = await getProjects();
      if (!projects.length || abort.signal.aborted) return;
      source ??= new DatabaseSync(join(root, "tasks.sqlite"), { readOnly: true, timeout: 0 });
      receipts ??= new DatabaseSync(join(root, "windows-notifications.sqlite"), { timeout: 0 });
      read ??= notificationReader(source, receipts, started);
      for (let checked = 0; checked < projects.length; checked++) {
        position %= projects.length;
        const sound = read(projects[position++], Date.now(), options);
        if (sound) {
          await playWindowsNotification(sound, abort.signal);
          break;
        }
      }
    } catch { /* Missing database, contention and playback failures are local and best effort. */ }
    finally { busy = false; }
  }, 1000).unref();
  return () => {
    clearInterval(timer);
    abort.abort();
    try { source?.close(); } catch {}
    try { receipts?.close(); } catch {}
  };
}
