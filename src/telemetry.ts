import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { verifyServerAccount } from "./account.js";
import { withAppServer } from "./app-server.js";
import { difference, tokenCounts, type TokenCounts } from "./codex.js";
import type { CodexProfile } from "./profiles.js";
import { samePath, taskId } from "./projects.js";

const label = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const timestamp = z.string().datetime({ offset: true });

async function readRollout(profile: CodexProfile, sessionId: string, cwd: string, limit: number, tail: boolean) {
  // Bind the fallback to a verified app-server thread and its expected profile and project directory.
  const metadata = await withAppServer(cwd, profile, async app => {
    await verifyServerAccount(app, profile);
    return z.object({ thread: z.object({ id: taskId, cwd: z.string(), path: z.string().nullable() }) })
      .parse(await app.request("thread/read", { threadId: sessionId, includeTurns: false })).thread;
  });
  if (metadata.id !== sessionId || !samePath(metadata.cwd, cwd) || !metadata.path || !isAbsolute(metadata.path)
    || !basename(metadata.path).toLowerCase().endsWith("-" + sessionId.toLowerCase() + ".jsonl")) return null;
  // Resume can return Windows' extended-length spelling for the same drive path.
  const reported = process.platform === "win32" && metadata.path.startsWith("\\\\?\\")
    && /^[A-Za-z]:[\\/]/.test(metadata.path.slice(4)) ? metadata.path.slice(4) : metadata.path;
  return readLocalRollout(profile, reported, limit, tail);
}

async function readLocalRollout(profile: CodexProfile, reported: string, limit: number, tail: boolean, head = false) {
  const expectedRoot = join(profile.home, "sessions");
  const root = await realpath(expectedRoot);
  if (!samePath(expectedRoot, root)) return null;
  const physical = await realpath(reported);
  const name = relative(root, physical);
  if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name) || !samePath(physical, reported)) return null;
  const expected = await lstat(physical);
  if (!expected.isFile() || expected.nlink !== 1) return null;
  const file = await open(physical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== expected.ino || stat.dev !== expected.dev) return null;
    if (!tail && stat.size > limit) return null;
    const bytes = Buffer.alloc(Math.min(stat.size, limit));
    const offset = head ? 0 : stat.size - bytes.length;
    let received = 0;
    while (received < bytes.length) {
      const { bytesRead } = await file.read(bytes, received, bytes.length - received, offset + received);
      if (!bytesRead) break;
      received += bytesRead;
    }
    const lines = bytes.subarray(0, received).toString("utf8").split("\n");
    if (offset > 0) lines.shift();
    return lines;
  } finally { await file.close(); }
}

export async function readTurnTelemetry(profile: CodexProfile, sessionId: string, cwd: string, startedAt: number, endedAt = Date.now()) {
    return parseTurn(await readRollout(profile, sessionId, cwd, 2 * 1024 * 1024, true), cwd, startedAt, endedAt);
}

function parseTurn(lines: string[] | null, cwd: string, startedAt: number, endedAt: number) {
    if (!lines) return null;
    let turn: { model: string; effort: string | null; id: string } | null = null;
    let threadTotal: ReturnType<typeof tokenCounts> = null;
    let lastRequest: ReturnType<typeof tokenCounts> = null;
    let completed: string | null = null;
    const tokenSnapshots = new Set<string>();
    for (const line of lines) {
      if (!line.includes('"type":"turn_context"') && !line.includes('"type":"token_count"')
        && !line.includes('"type":"task_complete"')) continue;
      let raw;
      try { raw = JSON.parse(line); } catch { continue; }
      if (!raw || !timestamp.safeParse(raw.timestamp).success) continue;
      const recordedAt = Date.parse(raw.timestamp);
      if (recordedAt < startedAt - 500 || recordedAt > endedAt) continue;
      if (raw.type === "turn_context") {
        const parsed = z.object({ model: label, effort: label.nullish(), turn_id: taskId, cwd: z.string() }).safeParse(raw.payload);
        if (!parsed.success || !samePath(parsed.data.cwd, cwd)) continue;
        turn = { model: parsed.data.model, effort: parsed.data.effort ?? null, id: parsed.data.turn_id };
        threadTotal = lastRequest = null;
        completed = null;
        tokenSnapshots.clear();
      } else if (raw.type === "event_msg" && turn && raw.payload?.type === "token_count") {
        const reportedTotal = tokenCounts(raw.payload.info?.total_token_usage);
        if (reportedTotal) {
          threadTotal = reportedTotal;
          tokenSnapshots.add(JSON.stringify(reportedTotal));
        }
        lastRequest = tokenCounts(raw.payload.info?.last_token_usage);
      } else if (raw.type === "event_msg" && turn && raw.payload?.type === "task_complete" && raw.payload.turn_id === turn.id) {
        completed = turn.id;
      }
    }
    return turn ? { turn, completed, threadTotal, lastRequest, distinctTokenSnapshots: tokenSnapshots.size } : null;
}

export async function readReviewTelemetry(profile: CodexProfile, parentId: string, cwd: string, startedAt: number, endedAt = Date.now()) {
  // The installed App Server keeps native review usage in a child rollout and can omit it from the parent stream.
  const days = new Set<string>();
  for (const instant of [startedAt, endedAt]) {
    const date = new Date(instant);
    days.add(date.toISOString().slice(0, 10).replaceAll("-", "/"));
    days.add([date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("/"));
  }
  const metadata = z.object({ type: z.literal("session_meta"), payload: z.object({
    id: taskId, parent_thread_id: z.literal(parentId), cwd: z.string(), source: z.object({ subagent: z.literal("review") }),
  }) });
  let match: string | undefined;
  for (const date of days) {
    const folder = join(profile.home, "sessions", date);
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/i.test(entry.name)) continue;
      const path = join(folder, entry.name);
      const stat = await lstat(path).catch(() => null);
      if (!stat || stat.mtimeMs < startedAt - 1000 || stat.mtimeMs > endedAt + 1000) continue;
      const lines = await readLocalRollout(profile, path, 128 * 1024, true, true).catch(() => null);
      if (!lines?.[0]) continue;
      let raw: unknown;
      try { raw = JSON.parse(lines[0]); } catch { continue; }
      const info = metadata.safeParse(raw);
      if (!info.success || !samePath(info.data.payload.cwd, cwd) || !entry.name.endsWith("-" + info.data.payload.id + ".jsonl")) continue;
      if (match) return null;
      match = path;
    }
  }
  if (!match) return null;
  return parseTurn(await readLocalRollout(profile, match, 2 * 1024 * 1024, true), cwd, startedAt, endedAt);
}

// Full bounded logs allow the first turn to start from a known empty baseline.
export async function ordinaryUsage(profile: CodexProfile, sessionId: string, cwd: string) {
  const records = await readRollout(profile, sessionId, cwd, 8 * 1024 * 1024, false).catch(() => null);
  if (!records) return null;
  type Turn = { turnId: string; model: string; reasoningEffort: string | null; startedAt: number; endedAt: number | null;
    tokens: TokenCounts | null; rerouted: boolean };
  const turns: Turn[] = [];
  let total: TokenCounts | null = null;
  let baseline: TokenCounts | null = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0, cacheWriteInput: 0 };
  let active: Turn | null = null, latest: TokenCounts | null = null, hadMeta = false, previousIncomplete = false;
  for (const [index, line] of records.entries()) {
    if (!line.trim()) continue;
    let raw;
    try { raw = JSON.parse(line); } catch {
      if (index < records.length - 1) return null;
      break;
    }
    if (!raw || !timestamp.safeParse(raw.timestamp).success) continue;
    if (raw.type === "session_meta" && index === 0 && raw.payload?.id === sessionId && typeof raw.payload?.cwd === "string" && samePath(raw.payload.cwd, cwd)) {
      if (raw.payload.forked_from_id) return null;
      hadMeta = true;
    }
    if (raw.type === "turn_context") {
      const ctx = z.object({ model: label, effort: label.nullish(), turn_id: taskId, cwd: z.string() }).safeParse(raw.payload);
      if (!ctx.success || !samePath(ctx.data.cwd, cwd)) { active = null; baseline = null; continue; }
      const previous = turns.at(-1);
      if (previous?.turnId === ctx.data.turn_id) {
        if (previous.model !== ctx.data.model) previous.rerouted = true;
        continue;
      }
      if (active && active.endedAt === null) previousIncomplete = true;
      if (turns.some(({ turnId }) => turnId === ctx.data.turn_id)) return null;
      active = { turnId: ctx.data.turn_id, model: ctx.data.model, reasoningEffort: ctx.data.effort ?? null,
        startedAt: Date.parse(raw.timestamp), endedAt: null, tokens: null, rerouted: false };
      turns.push(active);
      latest = null;
    } else if (raw.type === "event_msg" && active && active.endedAt === null) {
      if (raw.payload?.type === "model_reroute") active.rerouted = true;
      if (raw.payload?.type === "token_count") {
        const counts = tokenCounts(raw.payload.info?.total_token_usage);
        if (counts) total = latest = counts;
      }
      if (raw.payload?.type === "task_complete" && raw.payload.turn_id === active.turnId) {
        active.endedAt = Date.parse(raw.timestamp);
        if (latest && baseline && !previousIncomplete) active.tokens = difference(latest, baseline);
        baseline = latest;
        previousIncomplete = false;
      }
    }
  }
  return hadMeta ? { turns, total } : null;
}
