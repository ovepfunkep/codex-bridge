import { ordinaryUsage } from "./telemetry.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readAccount } from "./account.js";
import { withAppServer, type AppServer } from "./app-server.js";
import { requireProfile, type CodexProfile } from "./profiles.js";
import type { ProfileId } from "./projects.js";
import { codexVersion } from "./codex.js";
import { BridgeError, configuration, pickProject, redact, samePath, stateRoot, taskId, type Project } from "./projects.js";

const expiresIn = 24 * 60 * 60 * 1000;
const threadSchema = z.object({
  id: taskId, cwd: z.string(), createdAt: z.number(), updatedAt: z.number(),
  forkedFromId: taskId.nullish(), sessionId: taskId.nullish(),
  status: z.object({ type: z.enum(["notLoaded", "idle", "active", "systemError"]) }),
  source: z.unknown(),
  modelProvider: z.string().max(128).optional(),
  ephemeral: z.boolean().optional(),
});
type Thread = z.infer<typeof threadSchema>;
type Share = Project["sessions"][number];
type Attachment = { profileId?: ProfileId; id: string; projectId: string; root: string; sessionId: string; lastTurnId: string; expiry: number };
let attachments: DatabaseSync;

function attachmentStore() {
  if (!attachments) {
    mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    attachments = new DatabaseSync(join(stateRoot, "attachments.sqlite"), { timeout: 3000 });
    attachments.exec("CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, expiry INTEGER NOT NULL, data TEXT NOT NULL)");
  }
  return attachments;
}

function sourceName(source: unknown) {
  if (typeof source !== "string") return "other";
  return ["cli", "vscode", "exec", "appServer", "unknown"].includes(source) ? source : "other";
}

function describe(project: Project, share: Share, thread: Thread) {
  return {
    projectId: project.id, profileId: share.profileId, sessionId: thread.id, label: redact(share.label),
    sharedTreeId: thread.sessionId ?? null, forkedFromId: thread.forkedFromId ?? null,
    source: sourceName(thread.source), lastUpdatedAt: new Date(thread.updatedAt * 1000).toISOString(),
    observerStatus: thread.status.type, observerStatusScope: "bridge_app_server_process",
    historyAllowed: share.readHistory, forkAllowed: share.allowFork,
    mode: "existing" as const,
  };
}

async function shareFor(projectId: string, sessionId: string, requested?: ProfileId) {
  const project = await pickProject(projectId, []);
  const profile = await requireProfile(requested, projectId);
  const share = project.sessions.find((entry) => entry.id === sessionId && entry.profileId === profile.id);
  if (!share) throw new BridgeError("This session is unavailable in the local project policy.");
  return { project, share, profile };
}

async function readShared(app: AppServer, project: Project, share: Share) {
  const { thread } = z.object({ thread: threadSchema }).parse(await app.request("thread/read", {
    threadId: share.id, includeTurns: false,
  }));
  if (thread.id !== share.id || thread.ephemeral || !samePath(thread.cwd, project.root)) {
    throw new BridgeError("The saved session does not belong to this approved project directory.");
  }
  return thread;
}

async function localObserver<T>(profile: CodexProfile, fn: (app: AppServer) => Promise<T>) {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  return withAppServer(stateRoot, profile, fn);
}

export async function listSessions(projectId: string, requested?: ProfileId) {
  const profile = await requireProfile(requested, projectId);
  const project = await pickProject(projectId, []);
  const shares = project.sessions.filter((session) => session.profileId === profile.id);
  if (!shares.length) return { projectId, profileId: profile.id, sessions: [], scope: "owner_shared_local_sessions" };
  const sessions = await localObserver(profile, async (app) => {
    const result = z.object({ data: z.array(threadSchema) }).parse(await app.request("thread/list", {
      cwd: project.root, useStateDbOnly: true, includedThreadIds: shares.map(({ id }) => id),
      sourceKinds: ["cli", "exec", "appServer", "vscode", "unknown"], limit: 25,
    }));
    return result.data.flatMap((thread) => {
      const share = shares.find(({ id }) => id === thread.id);
      return share && !thread.ephemeral && samePath(thread.cwd, project.root) ? [describe(project, share, thread)] : [];
    });
  });
  return { projectId, profileId: profile.id, sessions, scope: "owner_shared_local_sessions" };
}

export async function listUsageSessions(projectId: string, requested?: ProfileId) {
  const profile = await requireProfile(requested, projectId);
  const project = await pickProject(projectId, []);
  const allowed = new Set(project.sessions.filter((share) => share.profileId === profile.id && share.readUsageMetadata).map(({ id }) => id));
  if (!allowed.size) return { projectId, profileId: profile.id, sessions: [] };
  const result = await listSessions(projectId, profile.id);
  return { projectId, profileId: profile.id, sessions: result.sessions.filter(({ sessionId }) => allowed.has(sessionId))
    .map(({ sessionId, source, lastUpdatedAt }) => ({ sessionId, source, lastUpdatedAt })) };
}

export async function ordinarySessionUsage(projectId: string, sessionId: string, requested?: ProfileId) {
  const { project, share, profile } = await shareFor(projectId, sessionId, requested);
  if (!share.readUsageMetadata) throw new BridgeError("The owner has not enabled usage metadata for this session.");
  const stats = await ordinaryUsage(profile, sessionId, project.root);
  return { projectId, profileId: profile.id, sessionId, stats, availability: stats ? "measured" : "unavailable" };
}

export async function sessionInfo(projectId: string, sessionId: string, requested?: ProfileId) {
  const { project, share, profile } = await shareFor(projectId, sessionId, requested);
  return localObserver(profile, async (app) => describe(project, share, await readShared(app, project, share)));
}

export async function sessionHistory(projectId: string, sessionId: string, limit: number, requested?: ProfileId) {
  const { project, share, profile } = await shareFor(projectId, sessionId, requested);
  if (!share.readHistory) throw new BridgeError("The owner has not enabled export of text from this session.");
  return localObserver(profile, async (app) => {
    await readShared(app, project, share);
    const item = z.object({ type: z.string(), text: z.string().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() });
    const page = z.object({
      data: z.array(z.object({ turnId: taskId, item })), nextCursor: z.string().nullish(),
    }).parse(await app.request("thread/items/list", { threadId: sessionId, sortDirection: "desc", limit }));
    const messages = page.data.flatMap(({ turnId, item }) => {
      const user = item.type === "userMessage";
      if (!user && item.type !== "agentMessage") return [];
      const raw = user ? (item.content ?? []).filter((part) => part.type === "text").map(({ text }) => text).join("\n") : item.text;
      if (!raw) return [];
      const safe = redact(raw);
      return [{ turnId, role: user ? "user" : "assistant", text: safe.slice(0, 1200), truncated: safe.length > 1200 }];
    }).reverse();
    return { projectId, profileId: profile.id, sessionId, messages, moreItems: !!page.nextCursor, scope: "recent_text_only" };
  });
}

async function completedTurn(app: AppServer, sessionId: string) {
  const recent = z.object({ data: z.array(z.object({ id: taskId, status: z.string() })) })
    .parse(await app.request("thread/turns/list", { threadId: sessionId, limit: 20, sortDirection: "desc", itemsView: "notLoaded" }));
  const turn = recent.data.find(({ status }) => status === "completed");
  if (!turn) throw new BridgeError("This session has no recent completed turn available for a fork.");
  return turn.id;
}

export async function attachSession(projectId: string, sessionId: string, requested?: ProfileId) {
  const { project, share, profile } = await shareFor(projectId, sessionId, requested);
  if (!share.allowFork) throw new BridgeError("The owner has not enabled reuse of this session history in a fork.");
  const lastTurnId = await localObserver(profile, async (app) => {
    await readShared(app, project, share);
    return completedTurn(app, sessionId);
  });
  const attachment: Attachment = { profileId: profile.id, id: randomUUID(), projectId, root: project.root, sessionId,
    lastTurnId, expiry: Date.now() + expiresIn };
  const db = attachmentStore();
  db.prepare("DELETE FROM attachments WHERE expiry<=?").run(Date.now());
  if (Number(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()?.n) >= 100) {
    throw new BridgeError("Too many attachments. Detach an unused one.");
  }
  db.prepare("INSERT INTO attachments VALUES (?,?,?)").run(attachment.id, attachment.expiry, JSON.stringify(attachment));
  return attachmentView(attachment);
}

function attachmentView(attachment: Attachment) {
  return { attachmentId: attachment.id, profileId: attachment.profileId ?? "sonya", projectId: attachment.projectId, sourceSessionId: attachment.sessionId,
    throughTurnId: attachment.lastTurnId, expiresAt: new Date(attachment.expiry).toISOString(),
    mode: "fork_from_completed_turn" as const, active: true };
}

export async function resolveAttachment(projectId: string, attachmentId: string, requested?: ProfileId) {
  const row = attachmentStore().prepare("SELECT data FROM attachments WHERE id=? AND expiry>?")
    .get(attachmentId, Date.now());
  if (!row) throw new BridgeError("This attachment expired or was detached.");
  const attachment: Attachment = JSON.parse(String(row.data));
  attachment.profileId ??= "sonya";
  if (requested && requested !== attachment.profileId) throw new BridgeError("The attachment belongs to another Codex profile.");
  if (attachment.projectId !== projectId) throw new BridgeError("This attachment belongs to a different project.");
  const { project, share, profile } = await shareFor(projectId, attachment.sessionId, attachment.profileId ?? "sonya");
  if (!share.allowFork || !samePath(project.root, attachment.root)) throw new BridgeError("The owner changed the session policy.");
  return attachment;
}

export async function verifyFork(projectId: string, attachmentId: string, requested: ProfileId) {
  const attachment = await resolveAttachment(projectId, attachmentId, requested);
  const { project, share, profile } = await shareFor(projectId, attachment.sessionId, attachment.profileId ?? "sonya");
  await localObserver(profile, (app) => readShared(app, project, share));
  return attachment;
}

export async function requireSessionReuse(projectId: string, sessionId: string, requested: ProfileId) {
  const { share } = await shareFor(projectId, sessionId, requested);
  if (!share.allowFork) throw new BridgeError("The owner revoked reuse of this session history.");
}

export async function activeSession(projectId: string, attachmentId: string) {
  return attachmentView(await resolveAttachment(projectId, attachmentId));
}

export function detachSession(attachmentId: string) {
  return { attachmentId, detached: attachmentStore().prepare("DELETE FROM attachments WHERE id=?").run(attachmentId).changes > 0 };
}

export async function runtimeInfo(requested?: ProfileId) {
  const profile = await requireProfile(requested);
  const [cliVersion, config] = await Promise.all([codexVersion(), configuration()]);
  let identity: Awaited<ReturnType<typeof readAccount>> | undefined;
  if (cliVersion) {
    try {
      identity = await localObserver(profile, readAccount);
    } catch {
      // Auth status is optional and its raw response can include account metadata.
    }
  }
  return { profileId: profile.id, codexCliVersion: cliVersion, codexSdkVersion: null, codexSdkStatus: "not_used",
    backend: "codex_exec_jsonl", sessionBackend: "codex_app_server_stdio",
    authType: identity?.authType ?? "unavailable", identityVerified: identity?.identityVerified ?? false,
    accountFingerprint: identity?.accountFingerprint ?? null, accountIdentitySource: identity?.accountIdentitySource ?? null,
    configuredModel: profile.defaultModel ?? config.model ?? null,
    configuredReasoningEffort: profile.defaultReasoningEffort ?? null,
    allowedModels: profile.allowedModels ?? null, allowedReasoningEfforts: profile.allowedReasoningEfforts ?? null,
    accountLimitsVia: "get_codex_account_limits",
    modelSource: profile.defaultModel ? "profile" : config.model ? "owner_config" : "codex_noninteractive_default",
    actualModelSource: "get_task_result.result.runtime", cost: { status: "unavailable", reason: "No verified billing data from the task protocol." },
    subscriptionLimits: { status: "unavailable", reason: "Use get_codex_account_limits for the account quota snapshot." } };
}
