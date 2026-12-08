import { mkdir } from "node:fs/promises";
import { z } from "zod";
import { accountIdentity, AccountIdentityError, inspectAccount, readAccount, requireAccount } from "./account.js";
import { withAppServer, type AppServer } from "./app-server.js";
import { BridgeError, configuration, modelName, reasoningEffort, redact, stateRoot, type ProfileId } from "./projects.js";
import { requireProfile, type CodexProfile } from "./profiles.js";

export type Choices = { model?: string; reasoningEffort?: string };
type Source = "request" | "session" | "profile" | "owner_config" | "codex_catalog_default" | "codex_noninteractive_default";
export type Selection = Choices & { modelSource: Source; reasoningEffortSource: Source };

const modelSchema = z.object({
  id: modelName, model: modelName, displayName: z.string().max(200), hidden: z.boolean().optional(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort })).max(20),
  defaultReasoningEffort: reasoningEffort.nullish(), isDefault: z.boolean(),
  inputModalities: z.array(z.string().max(40)).optional(),
  serviceTiers: z.array(z.object({ id: z.string().max(80) })).max(20).optional(),
});
type Model = z.infer<typeof modelSchema>;

const cache = new Map<string, { at: number; models: Model[]; truncated: boolean }>();

async function observe<T>(profile: CodexProfile, command: (app: AppServer) => Promise<T>) {
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  return withAppServer(stateRoot, profile, command);
}

async function catalogue(profile: CodexProfile, refresh = false) {
  const auth = requireAccount(await inspectAccount(profile));
  const key = profile.id + "\0" + profile.home + "\0" + auth.accountFingerprint;
  const cached = cache.get(key);
  if (!refresh && cached && Date.now() - cached.at < 60_000) return { ...cached, bridgeCache: true };
  const result = await observe(profile, async (app) => {
    const observed = requireAccount(accountIdentity(profile, await readAccount(app)));
    if (observed.actualAccountFingerprint !== auth.actualAccountFingerprint) throw new BridgeError("Codex account changed before model discovery.");
    let cursor: string | undefined;
    const models: Model[] = [];
    for (let i = 0; i < 4; i++) {
      const page = z.object({ data: z.array(modelSchema).max(100), nextCursor: z.string().nullish() })
        .parse(await app.request("model/list", { modelProvider: "openai", limit: 50, includeHidden: false, cursor }));
      models.push(...page.data.filter((model) => !model.hidden));
      cursor = page.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return { at: Date.now(), models, truncated: !!cursor };
  }).catch((error: unknown) => {
    if (error instanceof BridgeError && error.message.includes("profile")) throw error;
    throw new BridgeError("Codex model catalogue is unavailable for this profile.");
  });
  cache.set(key, result);
  return { ...result, bridgeCache: false };
}

export async function listModels(id?: ProfileId, refresh = false) {
  const profile = await requireProfile(id);
  const result = await catalogue(profile, refresh);
  const config = await configuration();
  return {
    profileId: profile.id, source: "codex_app_server_model_list", provider: "openai",
    observedAt: new Date(result.at).toISOString(), bridgeCache: result.bridgeCache,
    upstreamCacheStatus: "unavailable", verifiesCurrentQuota: false, truncated: result.truncated,
    defaultModel: result.models.find((model) => model.isDefault)?.model ?? null,
    configuredModel: profile.defaultModel ?? config.model ?? null,
    configuredReasoningEffort: profile.defaultReasoningEffort ?? null,
    bridgeModes: ["agent", "inline"],
    models: result.models.map((model) => ({
      id: model.id, model: model.model, displayName: redact(model.displayName),
      supportedReasoningEfforts: model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
      defaultReasoningEffort: model.defaultReasoningEffort ?? null, isDefault: model.isDefault,
      inputModalities: model.inputModalities ?? null, serviceTiers: model.serviceTiers?.map(({ id }) => id) ?? null,
      allowedByBridge: !profile.allowedModels || profile.allowedModels.includes(model.model),
      allowedReasoningEfforts: model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort)
        .filter((effort) => !profile.allowedReasoningEfforts || profile.allowedReasoningEfforts.includes(effort)),
    })),
  };
}

function checkPolicy(profile: CodexProfile, selected: Choices) {
  if (profile.allowedModels && (!selected.model || !profile.allowedModels.includes(selected.model))) {
    throw new BridgeError("Select a model allowed by the current profile policy.");
  }
  if (profile.allowedReasoningEfforts && (!selected.reasoningEffort || !profile.allowedReasoningEfforts.includes(selected.reasoningEffort))) {
    throw new BridgeError("Select a reasoning effort allowed by the current profile policy.");
  }
}

export { checkPolicy };

export async function selectModel(profile: CodexProfile, request: Choices, inherit: Choices = {}): Promise<Selection> {
  const legacyModel = (await configuration()).model;
  const selection: Selection = {
    model: request.model ?? inherit.model ?? profile.defaultModel ?? legacyModel,
    modelSource: request.model ? "request" : inherit.model ? "session" : profile.defaultModel ? "profile" : legacyModel ? "owner_config" : "codex_noninteractive_default",
    reasoningEffort: request.reasoningEffort ?? inherit.reasoningEffort ?? profile.defaultReasoningEffort,
    reasoningEffortSource: request.reasoningEffort ? "request" : inherit.reasoningEffort ? "session" : profile.defaultReasoningEffort ? "profile" : "codex_noninteractive_default",
  };
  if (!selection.model && !selection.reasoningEffort && !profile.allowedModels && !profile.allowedReasoningEfforts) return selection;
  if (selection.model && profile.allowedModels && !profile.allowedModels.includes(selection.model)) checkPolicy(profile, selection);
  if (selection.reasoningEffort && profile.allowedReasoningEfforts && !profile.allowedReasoningEfforts.includes(selection.reasoningEffort)) checkPolicy(profile, selection);
  const catalog = await catalogue(profile);
  const chosen = selection.model
    ? catalog.models.find((model) => model.model === selection.model || model.id === selection.model)
    : catalog.models.find((model) => model.isDefault);
  if (!chosen) throw new BridgeError("The selected model is absent from this profile's Codex catalogue. Call list_codex_models.");
  if (!selection.model) selection.modelSource = "codex_catalog_default";
  selection.model = chosen.model;
  if (!selection.reasoningEffort && profile.allowedReasoningEfforts && chosen.defaultReasoningEffort) {
    selection.reasoningEffort = chosen.defaultReasoningEffort;
    selection.reasoningEffortSource = "codex_catalog_default";
  }
  if (selection.reasoningEffort && !chosen.supportedReasoningEfforts.some((option) => option.reasoningEffort === selection.reasoningEffort)) {
    throw new BridgeError("Reasoning effort " + selection.reasoningEffort + " is unsupported for " + chosen.model + ".");
  }
  checkPolicy(profile, selection);
  return selection;
}

const limitWindow = z.object({
  usedPercent: z.number().nonnegative(), windowDurationMins: z.number().nonnegative().nullish(),
  resetsAt: z.number().int().nonnegative().max(4_102_444_800).nullish(),
}).transform((w) => ({ usedPercent: w.usedPercent, durationMinutes: w.windowDurationMins ?? null,
  resetsAt: w.resetsAt == null ? null : new Date(w.resetsAt * 1000).toISOString() }));
const rateSnapshot = z.object({
  limitId: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/).nullish(), primary: limitWindow.nullish(), secondary: limitWindow.nullish(),
  rateLimitReachedType: z.enum(["rate_limit_reached", "workspace_owner_credits_depleted", "workspace_member_credits_depleted",
    "workspace_owner_usage_limit_reached", "workspace_member_usage_limit_reached"]).nullish().catch(null),
});

export async function accountLimits(id?: ProfileId) {
  const profile = await requireProfile(id);
  let identity = accountIdentity(profile);
  try {
    const result = await observe(profile, async (app) => {
      const before = await readAccount(app);
      identity = accountIdentity(profile, before);
      if (identity.identityStatus === "account_mismatch" || !identity.accountFingerprint) requireAccount(identity);
      const snapshot = await app.request("account/rateLimits/read", {});
      const after = await readAccount(app);
      if (before.authType !== after.authType || before.accountFingerprint !== after.accountFingerprint) {
        throw new BridgeError("The Codex account changed while reading limits.");
      }
      identity = accountIdentity(profile, after);
      return z.object({
        ordinaryUsageAllowed: z.boolean().nullish(), rateLimits: rateSnapshot.nullish(),
        rateLimitsByLimitId: z.record(z.string(), rateSnapshot).nullish(),
      }).parse(snapshot);
    });
    const buckets = Object.values(result.rateLimitsByLimitId ?? {});
    if (!buckets.length && result.rateLimits) buckets.push(result.rateLimits);
    const ordinaryUsageAllowed = result.ordinaryUsageAllowed ?? null;
    if (!buckets.some((bucket) => bucket.primary || bucket.secondary || bucket.rateLimitReachedType) && ordinaryUsageAllowed === null) {
      return { ...identity, status: "unavailable" as const, reason: "No account limit fields were reported." };
    }
    return { ...identity, status: "reported" as const, source: "codex_app_server_account_rate_limits", bridgeCache: false,
      observedAt: new Date().toISOString(), ordinaryUsageAllowed, buckets: buckets.slice(0, 20) };
  } catch (error) {
    if (!(error instanceof AccountIdentityError) && !identity.accountFingerprint) identity = await inspectAccount(profile);
    return { ...identity, status: "unavailable" as const, reason: error instanceof AccountIdentityError ? error.message : "The account or Codex App Server did not provide limits." };
  }
}
