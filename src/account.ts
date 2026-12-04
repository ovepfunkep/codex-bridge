import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AppServer } from "./app-server.js";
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
  return { authType, identityVerified: accountFingerprint !== null, accountFingerprint,
    accountIdentitySource: accountFingerprint ? "codex_account_read_local_hmac" : null };
}
