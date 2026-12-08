import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { withAppServer, type AppServer } from "./app-server.js";
import { checkProfileHome, type CodexProfile } from "./profiles.js";
import { BridgeError, checkedRoot, stateRoot } from "./projects.js";

async function identityKey() {
  const path = join(await checkedRoot(stateRoot), "account-identity.key");
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!existing) {
    const temporary = path + "." + randomUUID();
    await writeFile(temporary, randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      // Publish a complete key without replacing a key created by another Bridge process.
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      await unlink(temporary);
    }
  }
  const stat = existing ?? await lstat(path);
  if (!stat.isFile() || stat.size !== 32) throw new BridgeError("Codex account identity key is unavailable.");
  const key = await readFile(path);
  if (key.length !== 32) throw new BridgeError("Codex account identity key is unavailable.");
  return key;
}

export async function readAccount(app: AppServer) {
  const { account } = z.object({
    account: z.object({ type: z.string(), email: z.string().trim().min(1).max(320).nullish() }).nullable(),
  }).parse(await app.request("account/read", { refreshToken: false }));
  const authType = account?.type === "chatgpt" ? "chatgpt" : account?.type === "apiKey" ? "api" : "unavailable";
  const accountFingerprint = authType === "chatgpt" && account?.email
    ? "acct_" + createHmac("sha256", await identityKey())
      .update("codex-chatgpt-email-v1\0" + account.email.toLowerCase(), "utf8").digest("hex").slice(0, 32)
    : null;
  return { authType, accountFingerprint,
    accountIdentitySource: accountFingerprint ? "codex_account_read_local_hmac" : null };
}

export function accountIdentity(profile: CodexProfile, observed?: Awaited<ReturnType<typeof readAccount>>, unavailable = "identity_unavailable") {
  const expected = profile.expectedAccountFingerprint ?? null;
  const actual = observed?.accountFingerprint ?? null;
  const identityStatus = !profile.enabled ? "disabled" : !actual ? unavailable : !expected ? "account_unbound" : actual !== expected ? "account_mismatch" : "verified";
  return { profileId: profile.id, selectedProfileId: profile.id, authType: observed?.authType ?? "unavailable",
    accountFingerprint: actual, actualAccountFingerprint: actual, expectedAccountFingerprint: expected,
    accountIdentitySource: observed?.accountIdentitySource ?? null, authorizationSource: "profile_auth_file",
    identityStatus, identityVerified: identityStatus === "verified" };
}

export async function inspectAccount(profile: CodexProfile) {
  if (!profile.enabled) return accountIdentity(profile);
  try {
    if (!await checkProfileHome(profile)) return accountIdentity(profile, undefined, "login_required");
  } catch { return accountIdentity(profile, undefined, "profile_home_unavailable"); }
  try { return accountIdentity(profile, await withAppServer(stateRoot, profile, readAccount)); }
  catch { return accountIdentity(profile); }
}

export function withDuplicateAccounts<T extends { profileId: string; accountFingerprint: string | null }>(profiles: T[]) {
  return profiles.map(profile => ({ ...profile, matchingProfiles: profile.accountFingerprint ? profiles
    .filter(other => other.profileId !== profile.profileId && other.accountFingerprint === profile.accountFingerprint)
    .map(other => other.profileId) : [] }));
}

export class AccountIdentityError extends BridgeError {
  constructor(readonly identity: ReturnType<typeof accountIdentity>) {
    super("CODEX_" + identity.identityStatus.toUpperCase() + " for profile " + identity.profileId + ". Confirm the intended login locally.");
  }
}

export function requireAccount(identity: ReturnType<typeof accountIdentity>) {
  if (!identity.identityVerified) throw new AccountIdentityError(identity);
  return identity;
}

export async function verifyServerAccount(app: AppServer, profile: CodexProfile) {
  return requireAccount(accountIdentity(profile, await readAccount(app)));
}

// CLI exec does not emit account identity. Check that the file used for the
// official preflight is unchanged immediately before spawning its isolated CLI.
function credentialDigest(profile: CodexProfile) {
  return createHash("sha256").update(readFileSync(join(profile.home, "auth.json"))).digest("hex");
}

export async function guardCliAccount(profile: CodexProfile) {
  if (!await checkProfileHome(profile)) throw new AccountIdentityError(accountIdentity(profile, undefined, "login_required"));
  const before = credentialDigest(profile);
  const identity = requireAccount(await inspectAccount(profile));
  const assertUnchanged = () => {
    let current: string | undefined;
    try { current = credentialDigest(profile); } catch { /* Auth file was removed or became unreadable. */ }
    if (current !== before) throw new AccountIdentityError({ ...identity,
      actualAccountFingerprint: null, accountFingerprint: null, identityVerified: false, identityStatus: "credential_changed" });
  };
  assertUnchanged();
  return { identity, assertUnchanged };
}
