import { AccountIdentityError, verifyServerAccount } from "./account.js";
import { z } from "zod";
import { AppServer } from "./app-server.js";
import type { Outcome, TokenCounts } from "./codex.js";
import type { CodexProfile } from "./profiles.js";
import { BridgeError, redact, samePath } from "./projects.js";
import { gitEvidencePath } from "./review-context.js";

const thread = z.object({
  thread: z.object({ id: z.uuid() }),
  cwd: z.string(),
  approvalPolicy: z.literal("never"),
  activePermissionProfile: z.object({ id: z.literal("bridge"), extends: z.null() }),
});
const usage = z.object({
  inputTokens: z.number().int().nonnegative(), cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(), reasoningOutputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
}).transform((counts): TokenCounts => ({ input: counts.inputTokens, cachedInput: counts.cachedInputTokens,
  output: counts.outputTokens, reasoning: counts.reasoningOutputTokens, total: counts.totalTokens }));

export async function nativeReview(cwd: string, profile: CodexProfile, options: {
  git: string; model?: string; reasoningEffort?: string; signal: AbortSignal; cancelled: () => boolean;
  progress: (type: string, sessionId?: string, message?: string) => void;
}): Promise<Outcome> {
  const { signal, cancelled, progress } = options;
  const outcome: Outcome = { state: "failed", error: "CODEX_REVIEW_DID_NOT_COMPLETE", truncated: false, exitCode: null };
  if (signal.aborted) {
    return { ...outcome, state: cancelled() ? "cancelled" : "timed_out", error: cancelled() ? "CANCEL_REQUESTED" : "CODEX_TIMEOUT" };
  }
  const server = await AppServer.launch(cwd, false, signal, profile, options);
  let sessionId: string | undefined, turnId: string | undefined;
  let lastUsage: Outcome["usage"];
  let reviewText: string | undefined;
  let terminal: { id: string; status: string } | undefined;
  let wake!: () => void;
  const complete = new Promise<void>((resolve) => { wake = resolve; });
  server.onLoss = wake;
  signal.addEventListener("abort", wake, { once: true });
  try {
    await server.initialize();
    outcome.accountIdentity = await verifyServerAccount(server, profile);
    const opened = thread.parse(await server.request("thread/start", {
      cwd, runtimeWorkspaceRoots: [cwd], permissions: "bridge", approvalPolicy: "never",
      model: options.model, ephemeral: false,
    }));
    if (!samePath(cwd, opened.cwd)) throw new BridgeError("Codex did not confirm the requested review working directory.");
    sessionId = opened.thread.id;
    outcome.sessionId = sessionId;
    outcome.durableSession = true;
    progress("thread.started", sessionId);
    server.onNotification = (method, raw) => {
      const event = z.object({ threadId: z.string(), turnId: z.string().optional(), turn: z.unknown().optional(),
        item: z.unknown().optional(), tokenUsage: z.unknown().optional() }).safeParse(raw);
      if (!event.success || event.data.threadId !== sessionId || (turnId && event.data.turnId && event.data.turnId !== turnId)) return;
      if (method === "item/started" || method === "item/updated") progress(method, sessionId);
      if (method === "item/completed") {
        const item = z.object({ type: z.literal("exitedReviewMode"), review: z.string() }).safeParse(event.data.item);
        if (item.success) reviewText = item.data.review;
        progress(method, sessionId, item.success ? redact(item.data.review).slice(0, 2048) : undefined);
      }
      if (method === "thread/tokenUsage/updated") {
        const read = z.object({ total: usage, last: usage }).safeParse(event.data.tokenUsage);
        if (read.success) lastUsage = { task: read.data.total, threadTotal: read.data.total, lastRequest: read.data.last };
      }
      if (method === "turn/completed") {
        const turn = z.object({ id: z.uuid(), status: z.string() }).safeParse(event.data.turn);
        if (turn.success) { terminal = turn.data; wake(); }
      }
    };
    const accepted = z.object({ reviewThreadId: z.uuid(), turn: z.object({ id: z.uuid() }) }).parse(
      await server.request("review/start", { threadId: sessionId, delivery: "inline", target: process.platform === "win32" ? {
        type: "custom",
        instructions: "Review all changes in this isolated Git snapshot for actionable regressions. Use the actual Git status and separate stage patches in "
          + gitEvidencePath + "/status.txt, staged.patch and unstaged.patch. Read files marked ?? directly. Cite changed lines. "
          + "Use nearby sources and Git history to check each finding. Keep the repository read-only.",
      } : { type: "uncommittedChanges" } }));
    if (accepted.reviewThreadId !== sessionId) throw new BridgeError("Codex attached the review to a different thread.");
    turnId = accepted.turn.id;
    progress("review.started", sessionId);
    await complete;
    if (!signal.aborted && terminal?.id === turnId) {
      outcome.turnId = turnId;
      if (terminal.status === "completed" && reviewText?.trim()) {
        const text = redact(reviewText).replaceAll(cwd + "\\", "").replaceAll(cwd.replaceAll("\\", "/") + "/", "");
        outcome.state = "completed";
        outcome.error = undefined;
        outcome.answer = text.slice(0, 28 * 1024);
        outcome.truncated = text.length > 28 * 1024;
      } else if (terminal.status === "failed") outcome.error = "CODEX_REVIEW_FAILED";
    }
    outcome.usage = lastUsage;
  } catch (error) {
    if (error instanceof AccountIdentityError) {
      outcome.accountIdentity = error.identity;
      outcome.error = "CODEX_" + error.identity.identityStatus.toUpperCase();
    }
    if (error instanceof BridgeError && !signal.aborted) outcome.errorDetail = error.message;
  } finally {
    signal.removeEventListener("abort", wake);
    if (signal.aborted) {
      if (sessionId && turnId) server.interrupt(sessionId, turnId);
      outcome.state = cancelled() ? "cancelled" : "timed_out";
      outcome.error = cancelled() ? "CANCEL_REQUESTED" : "CODEX_TIMEOUT";
    }
    const closed = await server.close(outcome.state !== "completed",
      () => !!turnId && terminal?.id === turnId && ["completed", "interrupted", "failed"].includes(terminal.status));
    outcome.exitCode = closed.exitCode;
    if (!closed.confirmed) {
      outcome.state = "failed";
      outcome.error = "CODEX_TERMINATION_UNCONFIRMED";
    }
  }
  return outcome;
}
