import type { z } from "zod";
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { profileStorageArgs, cli, codexEnvironment } from "./codex.js";
import { BridgeError, checkedRoot, configuration, localPath, samePath, stateRoot, type ProfileId, modelPolicy } from "./projects.js";

const legacyHome = localPath("CODEX_BRIDGE_SONYA_HOME", join(homedir(), ".codex"));
const ivanHome = join(stateRoot, "codex-profiles", "ivan");
export const profileIds = ["sonya", "ivan"] as const;

export type CodexProfile = z.infer<typeof modelPolicy> & {
  id: ProfileId;
  home: string;
  enabled: boolean;
  readProjects: string[];
  editProjects: string[];
};

export async function profilePolicy(id?: ProfileId): Promise<CodexProfile> {
  const config = await configuration();
  const selected = id ?? config.defaultProfile;
  const legacy = selected === "sonya";
  const policy = config.codexProfiles[selected] ?? {
    enabled: legacy,
    readProjects: legacy ? config.projects.map((project) => project.id) : [],
    editProjects: legacy ? config.projects.filter((project) => project.allowTasks).map((project) => project.id) : [],
  };
  return { id: selected, home: legacy ? legacyHome : ivanHome, ...policy };
}

function contains(root: string, child: string) {
  const path = relative(root, child);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT") return null;
  throw error;
}

export async function checkProfileHome(profile: CodexProfile) {
  const other = profile.id === "sonya" ? ivanHome : legacyHome;
  const [home, physicalOther] = await Promise.all([
    checkedRoot(profile.home).catch(missing), realpath(other).catch(missing),
  ]);
  if ([other, physicalOther].some((root) => root &&
    (contains(root, profile.home) || contains(profile.home, root)))) {
    throw new BridgeError("Codex profile homes must be separate.");
  }
  if (!home) return false;
  for (const name of ["config.toml", "sessions", "archived_sessions"]) {
    const path = join(home, name);
    const stat = await lstat(path).catch(missing);
    if (stat && (stat.isSymbolicLink() || !samePath(await realpath(path), path))) {
      throw new BridgeError("Linked Codex profile configuration or sessions are unavailable.");
    }
  }
  const authPath = join(home, "auth.json");
  const auth = await lstat(authPath).catch(missing);
  if (auth && (!auth.isFile() || auth.nlink !== 1 || !samePath(await realpath(authPath), authPath))) {
    throw new BridgeError("Linked profile credentials are unavailable.");
  }
  return !!auth;
}

export async function requireProfileCredentials(profile: CodexProfile) {
  if (!await checkProfileHome(profile)) throw new BridgeError("Codex profile has no local file login.");
}

export async function requireProfile(id?: ProfileId, projectId?: string, write = false) {
  const profile = await profilePolicy(id);
  if (!profile.enabled) throw new BridgeError("Codex profile " + profile.id + " is disabled. The owner can enable it locally.");
  if (projectId && (!profile.readProjects.includes(projectId) || (write && !profile.editProjects.includes(projectId)))) {
    throw new BridgeError("This action is unavailable for the selected Codex profile and project.");
  }
  return profile;
}

export async function profileStatus(profile: CodexProfile) {
  const base = { profileId: profile.id, enabled: profile.enabled };
  try {
    if (!await checkProfileHome(profile)) {
      return { ...base, authenticated: false, authType: "unavailable", status: "login_required" };
    }
  } catch {
    return { ...base, authenticated: false, authType: "unavailable", status: "profile_home_unavailable" };
  }
  return new Promise<{ profileId: ProfileId; enabled: boolean; authenticated: boolean; authType: string; status: string }>((resolve) => {
    if (process.env.CODEX_BRIDGE_CLI && !isAbsolute(cli)) {
      resolve({ ...base, authenticated: false, authType: "unavailable", status: "cli_unavailable" });
      return;
    }
    execFile(cli, [...profileStorageArgs(profile), "login", "status"],
      { env: codexEnvironment(profile), timeout: 5000, maxBuffer: 8192, windowsHide: true }, (error, stdout, stderr) => {
        const message = stdout + "\n" + stderr;
        const authType = !error && /logged in using chatgpt/i.test(message) ? "chatgpt"
          : !error && /logged in using (?:an? )?api key/i.test(message) ? "api" : "unavailable";
        const status = authType !== "unavailable" ? "authenticated"
          : /not logged in/i.test(message) ? "login_required" : "unavailable";
        resolve({ ...base, authenticated: authType !== "unavailable", authType, status });
      });
  });
}

export async function listProfiles() {
  const { defaultProfile } = await configuration();
  const profiles = await Promise.all(profileIds.map(async (id) => {
    const profile = await profilePolicy(id);
    return profile.enabled ? profileStatus(profile)
      : { profileId: id, enabled: false, authenticated: null, authType: "unavailable", status: "disabled" };
  }));
  return { defaultProfile, profiles, accessScope: "private_connector_owner" };
}

export async function profileInfo(id: ProfileId) {
  const profile = await profilePolicy(id);
  return { profileId: id, enabled: profile.enabled, readProjects: profile.readProjects, editProjects: profile.editProjects,
    storage: profile.id === "ivan" ? "isolated_home" : "existing_home", credentialsStore: "file",
    defaultModel: profile.defaultModel ?? null, defaultReasoningEffort: profile.defaultReasoningEffort ?? null,
    allowedModels: profile.allowedModels ?? null, allowedReasoningEfforts: profile.allowedReasoningEfforts ?? null,
    isDefault: id === (await configuration()).defaultProfile, identityVerified: false };
}
