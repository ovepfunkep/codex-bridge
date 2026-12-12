import { createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { finishCheck, finishTask, storeTransaction } from "./operation-stores.js";

type Store = "task" | "check";
type Claim = Readonly<{ id: string; owner: number; boot: string; attempt: string | null }>;
type Checkpoint = Readonly<{ revision: number; checksum: string; terminal: boolean }>;
type Intent = Claim & Readonly<{ status: string; finished: number }> & (
  | Readonly<{ kind: "task"; output: string; review: string | null; checkpoint: Checkpoint | null }>
  | Readonly<{ kind: "check"; result: string; stdout: string; stderr: string }>
);
type SourceRow = {
  state: string; owner: number | null; boot: string | null; attempt: string | null;
  finished: number | null; commit_id: string | null; committed_owner: number | null;
};
type Entry = { commit_id: string; sealed: Uint8Array };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const isUuid = (value: unknown) => typeof value === "string" && uuid.test(value);
const isDigest = (value: unknown) => typeof value === "string" && digest.test(value);
const positiveInt = (value: number) => Number.isSafeInteger(value) && value > 0;
const text = (value: string) => typeof value === "string" && !/[\u0000\uD800-\uDFFF]/u.test(value);

function object(value: string) {
  if (!text(value)) throw new Error();
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  return parsed;
}

// Keep result strings verbatim. Only the envelope is normalized for identical re-staging.
function encode(intent: Intent, kind: Store) {
  const { id, owner, boot, attempt, status, finished } = intent;
  if (intent.kind !== kind || !isUuid(id) || !positiveInt(owner) || !isUuid(boot) ||
      !Number.isSafeInteger(finished) || Math.abs(finished) > 8640000000000000) throw new Error();
  const common = { kind, id, owner, boot, attempt, status, finished };
  const workerStatuses = ["completed", "failed", "cancelled", "timed_out"];
  if (intent.kind === "check") {
    const { result, stdout, stderr } = intent;
    if (!isUuid(attempt) || ![...workerStatuses, "unavailable"].includes(status) ||
        object(result).stage !== status || !text(stdout) || !text(stderr)) throw new Error();
    return JSON.stringify({ ...common, result, stdout, stderr });
  }
  const { output, review, checkpoint } = intent;
  if (attempt !== null || !workerStatuses.includes(status)) throw new Error();
  const outcome = object(output);
  if (outcome.state !== status) throw new Error();
  if (review !== null) object(review);
  if (checkpoint !== null && (!positiveInt(checkpoint.revision) || !isDigest(checkpoint.checksum) ||
      typeof checkpoint.terminal !== "boolean")) throw new Error();
  const receipt = outcome.registeredCheck;
  if (receipt?.status === "passed" && (!checkpoint?.terminal ||
      receipt.checkpointChecksum !== checkpoint.checksum || !isUuid(receipt.checkRunId) ||
      !isDigest(receipt.sourceHash) || !isDigest(receipt.registrationHash) ||
      outcome.error === "CODEX_TERMINATION_UNCONFIRMED")) throw new Error();
  return JSON.stringify({ ...common, output, review, checkpoint: checkpoint && {
    revision: checkpoint.revision, checksum: checkpoint.checksum, terminal: checkpoint.terminal,
  } });
}

function databaseFile(db: DatabaseSync) {
  const file = db.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
  if (typeof file !== "string" || !file) throw new Error();
  return file;
}

function matchesCheckpoint(db: DatabaseSync, { id, checkpoint, output }: Extract<Intent, { kind: "task" }>) {
  const saved = db.prepare("SELECT revision, checksum, terminal, snapshot FROM task_checkpoints WHERE task_id=?").get(id);
  if (checkpoint === null) return saved === undefined;
  if (saved?.revision !== checkpoint.revision || saved.checksum !== checkpoint.checksum ||
      saved.terminal !== Number(checkpoint.terminal) || typeof saved.snapshot !== "string" ||
      createHash("sha256").update(saved.snapshot).digest("hex") !== checkpoint.checksum) return false;
  if (object(output).registeredCheck?.status !== "passed") return true;
  // The worker verifies registration and source bytes before sealing. Replay checks that
  // the exact saved snapshot still satisfies the existing registered-check binding.
  const snapshot = object(saved.snapshot);
  return snapshot.omitted === 0 && Array.isArray(snapshot.changes) &&
    (snapshot.resources === undefined || (Array.isArray(snapshot.resources) && snapshot.resources.length === 0));
}

/** Standalone host component. The caller supplies verified private storage, a host-only key
 * and the worker's result policy. The journal and source schemas must already be provisioned. */
export class CompletionJournal {
  readonly #db: DatabaseSync;
  readonly #file: string;
  readonly #kind: Store;
  readonly #identity: string;
  readonly #key: ReturnType<typeof createSecretKey>;
  readonly #eligible: (intent: Intent) => boolean;

  constructor(db: DatabaseSync, kind: Store, identity: string, key: Uint8Array, eligible: (intent: Intent) => boolean) {
    try {
      if ((kind !== "task" && kind !== "check") || !isUuid(identity) || key.byteLength !== 32 || db.isTransaction)
        throw new Error();
      this.#db = db;
      this.#file = databaseFile(db);
      this.#kind = kind;
      this.#identity = identity;
      this.#key = createSecretKey(key);
      this.#eligible = eligible;
      this.#verifyIdentity(db, "rc44_journal_identity");
      if (db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete") throw new Error();
      db.exec("PRAGMA synchronous=EXTRA; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF");
    } catch {
      throw new Error("Completion journal unavailable.");
    }
  }

  #verifyIdentity(db: DatabaseSync, table: "rc44_journal_identity" | "rc44_replay_source") {
    const row = db.prepare(`SELECT version, kind, store_id FROM ${table} WHERE singleton=1`).get();
    if (row?.version !== 1 || row.kind !== this.#kind || row.store_id !== this.#identity) throw new Error();
  }

  #entry(id: string) {
    return this.#db.prepare("SELECT commit_id, sealed FROM rc44_intents WHERE operation_id=?").get(id) as Entry | undefined;
  }

  #aad(id: string, commitId: string) {
    return Buffer.from(JSON.stringify([1, this.#kind, this.#identity, id, commitId]));
  }

  #read(id: string, entry: Entry) {
    const sealed = Buffer.from(entry.sealed);
    if (!isUuid(entry.commit_id) || sealed.length <= 28) throw new Error();
    const cipher = createDecipheriv("aes-256-gcm", this.#key, sealed.subarray(0, 12));
    cipher.setAAD(this.#aad(id, entry.commit_id));
    cipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString("utf8");
  }

  stage(intent: Intent): "sealed" | "conflict" | "pending" {
    try {
      const body = encode(intent, this.#kind);
      const sealedIntent: Intent = JSON.parse(body);
      const { id, owner } = sealedIntent;
      if (owner !== process.pid || this.#eligible(sealedIntent) !== true) return "pending";
      return storeTransaction(this.#db, () => {
        this.#verifyIdentity(this.#db, "rc44_journal_identity");
        const existing = this.#entry(id);
        if (existing) return this.#read(id, existing) === body ? "sealed" : "conflict";
        const commitId = randomUUID();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
        cipher.setAAD(this.#aad(id, commitId));
        const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
        const sealed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
        this.#db.prepare("INSERT INTO rc44_intents(operation_id, commit_id, sealed) VALUES(?,?,?)").run(id, commitId, sealed);
        return "sealed";
      });
    } catch {
      return "pending";
    }
  }

  replay(source: DatabaseSync, id: string, ownerInactive: (claim: Claim) => boolean):
    "committed" | "empty" | "conflict" | "pending" | "retirement_pending" {
    let decision: "empty" | "conflict" | "pending" | { commitId: string };
    try {
      if (!isUuid(id) || this.#db.isTransaction || databaseFile(source) === this.#file) return "pending";
      const mode = source.prepare("PRAGMA journal_mode").get()?.journal_mode;
      const synchronous = source.prepare("PRAGMA synchronous").get()?.synchronous;
      if (typeof mode !== "string" || !["delete", "truncate", "persist", "wal"].includes(mode) ||
          typeof synchronous !== "number" || synchronous < 2) return "pending";
      decision = storeTransaction(source, () => {
        this.#verifyIdentity(source, "rc44_replay_source");
        this.#verifyIdentity(this.#db, "rc44_journal_identity");
        const entry = this.#entry(id);
        if (!entry) return "empty";
        const body = this.#read(id, entry);
        const intent: Intent = JSON.parse(body);
        if (id !== intent.id || encode(intent, this.#kind) !== body) return "conflict";
        return this.#publish(source, intent, entry.commit_id, ownerInactive);
      });
    } catch {
      return "pending";
    }
    if (typeof decision === "string") return decision;
    // The source commit has returned. Match the precise entry in a separate journal transaction.
    try {
      storeTransaction(this.#db, () => {
        this.#verifyIdentity(this.#db, "rc44_journal_identity");
        this.#db.prepare("DELETE FROM rc44_intents WHERE operation_id=? AND commit_id=?").run(id, decision.commitId);
      });
      return "committed";
    } catch {
      return "retirement_pending";
    }
  }

  #publish(db: DatabaseSync, intent: Intent, commitId: string, ownerInactive: (claim: Claim) => boolean) {
    const { id, owner, boot, attempt, status, finished } = intent;
    const task = intent.kind === "task";
    const table = task ? "tasks" : "check_runs";
    const fields = task ? "owner, boot, NULL AS attempt, updated AS finished" :
      "pid AS owner, completion_boot AS boot, completion_attempt AS attempt, finished";
    const row = db.prepare(`SELECT state, ${fields}, completion_id AS commit_id,
      completion_owner AS committed_owner FROM ${table} WHERE id=?`).get(id) as SourceRow | undefined;
    if (!row || row.boot !== boot || row.attempt !== attempt) return "conflict";
    if (row.commit_id === commitId && row.state === status && row.finished === finished &&
        row.committed_owner === owner) return { commitId };
    const live = task ? row.state === "running" || row.state === "cancelling" :
      row.state === "running" && row.finished === null;
    if (!live || row.commit_id !== null || row.owner !== owner) return "conflict";
    if (ownerInactive({ id, owner, boot, attempt }) !== true) return "pending";
    if (task && !matchesCheckpoint(db, intent)) return "conflict";
    const changes = task ? finishTask(db, id, boot, status, finished, intent.output, intent.review) :
      finishCheck(db, id, { state: "running", pid: owner }, status, finished, intent.result, intent.stdout, intent.stderr);
    if (changes !== 1) throw new Error();
    if (db.prepare(`UPDATE ${table} SET completion_id=?, completion_owner=? WHERE id=? AND completion_id IS NULL`)
      .run(commitId, owner, id).changes !== 1) throw new Error();
    return { commitId };
  }
}
