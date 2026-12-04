import type { TokenCounts } from "./codex.js";
import type { ProfileId } from "./projects.js";
import { BridgeError } from "./projects.js";
import { requireProfile } from "./profiles.js";
import { ordinarySessionUsage } from "./sessions.js";
import { taskUsage } from "./tasks.js";

const pricingSource = "https://learn.chatgpt.com/docs/pricing?codex-pricing-plans=individual#token-rates";
const pricingVersion = "codex-credit-card-2026-11-30";
const checkedOn = "2026-11-30";
const rates = new Map<string, [number, number, number]>([
  ["gpt-6.2-astra", [200, 10, 1000]], ["gpt-6.2-sol", [50, 2.5, 250]],
  ["gpt-6-astra", [250, 25, 1250]], ["gpt-6.1-sol", [50, 2.5, 250]],
  ["gpt-6.1-terra", [25, 1.25, 125]], ["gpt-6-sol", [50, 5, 250]], ["gpt-6-luna", [2.5, 0.25, 12.5]],
]);
const fast = new Set(rates.keys());
type Speed = "standard" | "fast" | "ultrafast";

function speedFactor(model: string, speed: Speed, at: number) {
  if (speed === "standard") return 1;
  if (speed === "fast") return fast.has(model) ? 2 : null;
  if (model === "gpt-6.2-sol" || model === "gpt-6.2-astra") return at < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
  return model === "gpt-6-astra" || model === "gpt-6.1-sol" ? 6 : null;
}

export function creditReference(tokens: TokenCounts | null, model: string | null, modelMixed: boolean, speed: Speed = "standard", at?: number) {
  const rate = model && rates.get(model);
  const factor = model && (at !== undefined || speed === "standard") ? speedFactor(model, speed, at ?? 0) : null;
  const uncached = tokens && tokens.input >= tokens.cachedInput ? tokens.input - tokens.cachedInput : null;
  const credits = rate && factor && tokens && uncached !== null && tokens.reasoning <= tokens.output && !modelMixed
    && (tokens.total === null || tokens.total === tokens.input + tokens.output)
    ? (uncached * rate[0] + tokens.cachedInput * rate[1] + tokens.output * rate[2]) * factor / 1_000_000 : null;
  return { estimatedCredits: credits, pricingVersion, pricingSource, pricingMode: speed, pricingCheckedOn: checkedOn,
    pricingEffectiveOn: null, units: "credits_per_million_tokens", estimatedCreditsAvailability: credits === null ? "unavailable" : "reference_estimate",
    uncachedInputTokens: uncached, cachedInputTokens: tokens?.cachedInput ?? null, cacheWriteInputTokens: tokens?.cacheWriteInput ?? null,
    outputTokens: tokens?.output ?? null,
    cachedInputFraction: tokens?.input ? tokens.cachedInput / tokens.input : null,
    scope: "published_credit_rate_reference_actual_speed_and_charges_may_differ" };
}

type Ref = { taskId: string; profileId?: ProfileId } |
  { sessionId: string; turnId: string; projectId: string; profileId?: ProfileId };

async function measure(reference: Ref, speed: Speed) {
  if ("taskId" in reference) {
    const task = taskUsage(reference.taskId);
    if (reference.profileId && reference.profileId !== task.profileId) throw new BridgeError("Task is unavailable for that profile.");
    await requireProfile(task.profileId, task.projectId);
    const tokens = task.usage?.task ?? null, model = task.effectiveModel;
    return { source: "bridge", profileId: task.profileId, status: task.state, tokens, model, effort: task.effectiveReasoningEffort,
      elapsedMs: task.elapsedMs, requests: null, contextMode: task.contextMode, sessionId: task.sessionId, turnId: task.turnId,
      ...creditReference(tokens, model, task.modelRerouted !== false, speed, Date.parse(task.updatedAt)) };
  }
  const info = await ordinarySessionUsage(reference.projectId, reference.sessionId, reference.profileId);
  const turn = info.stats?.turns.find(({ turnId }) => turnId === reference.turnId);
  if (!turn) throw new BridgeError("Requested turn telemetry is unavailable.");
  return { source: "shared_session", profileId: info.profileId, status: turn.endedAt ? "completed" : "incomplete", model: turn.model,
    effort: turn.reasoningEffort, tokens: turn.tokens, elapsedMs: turn.endedAt === null ? null : turn.endedAt - turn.startedAt,
    requests: null, sessionId: reference.sessionId, turnId: reference.turnId,
    ...creditReference(turn.tokens, turn.model, turn.rerouted, speed, turn.startedAt) };
}

export async function compareUsage(left: Ref, right: Ref, speed: Speed) {
  const [a, b] = await Promise.all([measure(left, speed), measure(right, speed)]);
  function delta(first: number | null | undefined, second: number | null | undefined) {
    return first == null || second == null ? null : { absolute: second - first, relative: first === 0 ? null : (second - first) / first };
  }
  return { left: a, right: b, comparable: "conditions_unverified", sameModel: a.model !== null && a.model === b.model,
    sameTurn: a.sessionId !== null && a.sessionId === b.sessionId && a.turnId !== null && a.turnId === b.turnId,
    difference: { total: delta(a.tokens?.total, b.tokens?.total), input: delta(a.tokens?.input, b.tokens?.input),
      uncachedInput: delta(a.uncachedInputTokens, b.uncachedInputTokens), cachedInput: delta(a.cachedInputTokens, b.cachedInputTokens),
      output: delta(a.outputTokens, b.outputTokens), reasoning: delta(a.tokens?.reasoning, b.tokens?.reasoning),
      elapsedMs: delta(a.elapsedMs, b.elapsedMs), estimatedCredits: delta(a.estimatedCredits, b.estimatedCredits) } };
}
