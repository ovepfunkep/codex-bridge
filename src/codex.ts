import { ContentPolicyError, redact } from "./projects.js";
import { z } from "zod";
const uuid = z.uuid();
import { execFile } from "node:child_process";
import { finishTree } from "./process-tree.js";
import { JobProcess, windowsJobLauncher } from "./supervised-process.js";
import { delimiter, dirname, isAbsolute, join, parse, relative, sep } from "node:path";

export const windows = process.platform === "win32";
export const cli = process.env.CODEX_BRIDGE_CLI || (windows ? "codex.exe" : "codex");
const inherited = new Set("PATH PATHEXT SYSTEMROOT WINDIR COMSPEC USERPROFILE HOME HOMEDRIVE HOMEPATH LOCALAPPDATA APPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 TEMP TMP TMPDIR LANG LC_ALL".split(" "));
export const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => inherited.has(name.toUpperCase()))
  .map(([name, value]) => [windows ? name.toUpperCase() : name, value]));

export function codexSystemEnvironment() {
  if (!windows) return { SYSTEMROOT: env.SYSTEMROOT, WINDIR: env.WINDIR };
  const systemRoot = env.SYSTEMROOT || env.WINDIR || "C:\\Windows";
  // MXC needs the host system drive before the isolated turn starts.
  return { SYSTEMROOT: systemRoot, WINDIR: env.WINDIR || systemRoot, SystemDrive: parse(systemRoot).root.slice(0, 2) };
}

export function codexEnvironment(profile: { home: string }) {
  // Windows user directories are host plumbing. Codex storage is pinned separately.
  return { ...env, ...codexSystemEnvironment(), CODEX_HOME: profile.home };
}
export function profileStorageArgs(profile: { home: string }) {
  return ["-c", 'cli_auth_credentials_store="file"', "-c", "sqlite_home=" + JSON.stringify(profile.home.replaceAll("\\", "/"))];
}
export function repositoryGitSettings(executable: string, environment: NodeJS.ProcessEnv) {
  const gitDirectory = isAbsolute(executable) ? dirname(executable) : undefined;
  if (gitDirectory) environment.PATH = [gitDirectory, environment.PATH].filter(Boolean).join(delimiter);
  const system = codexSystemEnvironment().SYSTEMROOT;
  const path = windows ? [gitDirectory, system && join(system, "System32"), system].filter(Boolean).join(delimiter)
    : [gitDirectory, "/usr/bin", "/bin"].filter(Boolean).join(delimiter);
  const settings = { PATH: path, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: windows ? "NUL" : "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "",
    GCM_INTERACTIVE: "never" };
  for (const [name, value] of Object.entries(settings)) {
    if (name !== "PATH") environment[name] = value;
  }
  return Object.entries(settings).flatMap(([name, value]) => ["-c", "shell_environment_policy.set." + name + "=" + JSON.stringify(value)]);
}
export function codexVersion(): Promise<string | null> {
  if (process.env.CODEX_BRIDGE_CLI && !isAbsolute(cli)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(cli, ["--version"], { env, timeout: 3000, windowsHide: true, maxBuffer: 16 * 1024 },
      (error, stdout) => resolve(error ? null : /^codex-cli\s+([\w.+-]+)\s*$/m.exec(stdout)?.[1] ?? null));
  });
}

export async function isCodexAvailable() {
  return (await codexVersion()) !== null;
}

export interface Outcome {
  registeredCheck?: import("./task-check.js").TaskCheckReceipt;
  directChanges?: { changedMainProject: boolean | null; gitConflict?: boolean; recoveryAllowed: boolean; gitBefore?: object; gitAfter?: object; attribution: string };
  accountIdentity?: ReturnType<typeof import("./account.js").accountIdentity>;
  sessionId?: string;
  answer?: string;
  error?: string;
  errorDetail?: string;
  launchDiagnostic?: { stage: string; systemCode?: string };
  diagnostic?: ContentPolicyError["diagnostic"];
  state: "completed" | "failed" | "cancelled" | "timed_out";
  exitCode: number | null;
  truncated: boolean;
  runtime?: {
    model: string | null;
    initialModel: string | null;
    reasoningEffort: string | null;
    modelSource: string;
    modelRerouted: boolean;
    modelEvidence: "codex_turn_context" | "codex_reported_reroute";
  };
  usage?: {
    threadTotal: TokenCounts | null;
    task: TokenCounts | null;
    lastRequest: TokenCounts | null;
  };
  turnId?: string;
  durableSession?: boolean;
  authType?: string;
  codexElapsedMs?: number;
  limitObservation?: object;
  distinctTokenSnapshots?: number;
  reportedReroute?: string;
  repositoryContext?: {
    head?: string; from?: string; to?: string; operationChecksum?: string;
    availableFiles: number; changedFiles: number; excludedChangedFiles: number; excludedPaths: number;
    coverage: string; historyCommits: number; snapshotHash: string; gitEvidenceIncomplete: boolean;
    diagnostics?: ContentPolicyError["diagnostic"][];
  };
}

export interface TokenCounts {
  input: number;
  cachedInput: number;
  output: number;
  reasoning: number;
  total: number | null; cacheWriteInput?: number | null;
}

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const countsSchema = z.object({
  input_tokens: counter, cached_input_tokens: counter, output_tokens: counter, reasoning_output_tokens: counter,
  total_tokens: counter.optional(), cache_write_input_tokens: counter.optional(),
});
export function tokenCounts(value: unknown): TokenCounts | null {
  const result = countsSchema.safeParse(value);
  if (!result.success || (!result.data.input_tokens && !result.data.output_tokens)) return null;
  const counts = result.data;
  return { input: counts.input_tokens, cachedInput: counts.cached_input_tokens, output: counts.output_tokens,
    reasoning: counts.reasoning_output_tokens, total: counts.total_tokens ?? null, ...(counts.cache_write_input_tokens === undefined ? {} : { cacheWriteInput: counts.cache_write_input_tokens }) };
}

function cliUsage(value: unknown): Outcome["usage"] {
  const counts = tokenCounts(value);
  if (counts) return { threadTotal: counts, task: null, lastRequest: null };
}

export function difference(current: TokenCounts, baseline: TokenCounts): TokenCounts | null {
  const input = current.input - baseline.input;
  const cachedInput = current.cachedInput - baseline.cachedInput;
  const output = current.output - baseline.output;
  const reasoning = current.reasoning - baseline.reasoning;
  const total = current.total !== null && baseline.total !== null ? current.total - baseline.total : null;
  const cacheWriteInput = current.cacheWriteInput != null && baseline.cacheWriteInput != null ? current.cacheWriteInput - baseline.cacheWriteInput : null;
  return Math.min(input, cachedInput, output, reasoning, total ?? 0, cacheWriteInput ?? 0) < 0 ? null :
    { input, cachedInput, output, reasoning, total, ...(cacheWriteInput === null ? {} : { cacheWriteInput }) };
}

export function log(event: string, id?: string, status?: string) {
  // The logs contain fixed event names and metadata only. No prompt, path or child stream.
  process.stderr.write(JSON.stringify({ time: new Date().toISOString(), event, id, status }) + "\n");
}

export function restrictedSettings(cwd: string, write: boolean, exactReadFiles?: string[], liveWriteRoots: string[] = [], liveDeniedPaths: string[] = [], taskScratch?: string) {
  const entries = exactReadFiles === undefined ? [[cwd,write ? "write" : "read"]] :
    exactReadFiles.map(path => [path,"read"]).concat(liveWriteRoots.map(path => [path,"write"]),liveDeniedPaths.map(path => [path,"deny"]));
  if (taskScratch) entries.push([taskScratch,"write"]);
  const assignment = (path: string, mode: string) =>
    JSON.stringify(path.split(sep).join("/")) + "=" + JSON.stringify(mode);
  const absolute: string[] = [];
  const scoped: string[] = [];
  // Scope subpaths under this exact checkout, independent of Codex workspace roots.
  // Keep short configurations in their original form for older Codex versions.
  const compact = windows && exactReadFiles !== undefined && exactReadFiles.includes(cwd) &&
    entries.reduce((length,[path, mode]) => length + assignment(path,mode).length + 5,0) > 24_000;
  for (const [path, mode] of entries) {
    const subpath = compact ? relative(cwd,path) : "";
    if (compact && path === cwd) scoped.push(assignment(".",mode));
    else if (subpath && !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(".." + sep) &&
        join(cwd,subpath) === path) scoped.push(assignment(subpath,mode));
    else absolute.push(assignment(path,mode));
  }
  if (scoped.length) absolute.push(JSON.stringify(cwd.split(sep).join("/")) + "={" + scoped.join(",") + "}");
  const filesystem = '{":minimal"="read",' + absolute.join(",") + "}";
  return [
    'approval_policy="never"', 'default_permissions="bridge"', "permissions.bridge.filesystem=" + filesystem,
    "permissions.bridge.network.enabled=false", 'web_search="disabled"', "mcp_servers={}", "plugins={}",
    "features.hooks=false", "features.shell_snapshot=false", "features.apps=false", "features.plugins=false",
    "features.remote_plugin=false", "features.multi_agent=false", "features.goals=false", "features.memories=false",
    "features.computer_use=false", "features.browser_use=false", "features.in_app_browser=false",
    "features.image_generation=false", "features.view_image=false",
    'shell_environment_policy.inherit="none"', "allow_login_shell=false",
    ...(windows ? [
      'windows.sandbox="mxc"',
      "shell_environment_policy.set.SYSTEMROOT=" + JSON.stringify(env.SYSTEMROOT || "C:\\Windows"),
      "shell_environment_policy.set.WINDIR=" + JSON.stringify(env.WINDIR || env.SYSTEMROOT || "C:\\Windows"),
    ] : []),
  ].flatMap((setting) => ["-c", setting]);
}

export function scratchShellSettings(root: string) {
  const temp=join(root,"temp"), cache=join(root,"cache");
  const settings={TEMP:temp,TMP:temp,TMPDIR:temp,XDG_CACHE_HOME:cache,
    npm_config_cache:join(cache,"npm"),PIP_CACHE_DIR:join(cache,"pip"),UV_CACHE_DIR:join(cache,"uv"),
    PYTHONPYCACHEPREFIX:join(cache,"python"),PYTEST_ADDOPTS:"-o cache_dir=" + JSON.stringify(join(cache,"pytest").replaceAll("\\","/"))};
  return Object.entries(settings).flatMap(([name,value])=>["-c","shell_environment_policy.set."+name+"="+JSON.stringify(value)]);
}

function diagnoseCodexFailure(message: string) {
  if (/failed to load AGENTS\.md instructions/i.test(message) &&
      /(?:os error 5\b|permission denied|access is denied|access denied)/i.test(message)) {
    return { error: "CODEX_PROJECT_INSTRUCTIONS_ACCESS_DENIED",
      errorDetail: "Codex could not read project instructions at startup. Verify read access to AGENTS.md or AGENTS.override.md in the project policy." };
  }
  if (/MXC requires nonempty Unicode host SystemDrive/i.test(message)) {
    return { error: "CODEX_MXC_HOST_SYSTEM_DRIVE_MISSING", errorDetail: "MXC could not start because Codex did not receive the Windows host SystemDrive." };
  }
  if (/login required|not logged in|unauthorized|authentication failed|\b401\b/i.test(message)) {
    return { error: "CODEX_AUTH_OR_ACCESS", errorDetail: "Codex reported a login or access failure." };
  }
  if (/failed to prepare MXC sandbox|MXC provisioning|MXC (?:is )?unavailable/i.test(message)) {
    return { error: "CODEX_MXC_STARTUP_FAILED", errorDetail: "Codex failed to initialize the Windows MXC isolation environment." };
  }
  if (/failed to (?:parse|load) (?:the )?config(?:uration)?|error loading (?:the )?config|unknown (?:configuration key|field)|permission profile/i.test(message)) {
    return { error: "CODEX_CONFIG_REJECTED", errorDetail: "Codex rejected the startup configuration or permission profile." };
  }
  if (/sandbox|provisioning/i.test(message)) {
    return { error: "CODEX_SANDBOX_STARTUP_FAILED", errorDetail: "Codex reported a failure preparing its isolation environment." };
  }
}

export async function runCodex(options: {
  profile: { home: string };
  cwd: string;
  prompt: string;
  write: boolean;
  resume?: string;
  model?: string;
  reasoningEffort?: string;
  repositoryGit?: string;
  inline?: boolean;
  exactReadFiles?: string[];
  liveWriteRoots?: string[];
  liveDeniedPaths?: string[];
  livePath?: string;
  taskScratch?: string;
  timeoutMs: number | null;
  assertAccountUnchanged: () => void;
  cancelled: () => boolean;
  progress: (type: string, sessionId?: string, message?: string) => void;
}): Promise<Outcome> {
  if (process.env.CODEX_BRIDGE_CLI && !isAbsolute(cli)) {
    return { state: "failed", exitCode: null, truncated: false, error: "INVALID_CODEX_PATH" };
  }
  const launch = await windowsJobLauncher();
  if (options.cancelled()) {
    return { state: "cancelled", exitCode: null, truncated: false, error: "CANCEL_REQUESTED" };
  }
  const args = ["--strict-config", ...restrictedSettings(options.cwd, options.write, options.exactReadFiles, options.liveWriteRoots, options.liveDeniedPaths, options.taskScratch), ...profileStorageArgs(options.profile), "exec", "--ignore-user-config", "--ignore-rules",
    "--skip-git-repo-check", "--json", "--color", "never"];
  if (options.model) args.push("--model", options.model);
  if (options.reasoningEffort) args.push("-c", "model_reasoning_effort=" + JSON.stringify(options.reasoningEffort));
  if (options.inline) args.push("-c", "features.shell_tool=false", "-c", "features.skill_search=false");
  if (options.exactReadFiles) args.push("-c", "shell_environment_policy.set.PYTHONDONTWRITEBYTECODE=\"1\"");
  if (options.livePath) args.push("-c", "shell_environment_policy.set.PATH=" + JSON.stringify(options.livePath));
  if (options.taskScratch) args.push(...scratchShellSettings(options.taskScratch));
  const environment: NodeJS.ProcessEnv = codexEnvironment(options.profile);
  if (options.repositoryGit) args.push(...repositoryGitSettings(options.repositoryGit, environment));
  if (options.resume) args.push("resume", options.resume);
  args.push("-");

  return new Promise((resolve) => {
    options.assertAccountUnchanged();
    const child = launch(cli,args,{ cwd:options.cwd, env:environment });
    const maxLine = 512 * 1024;
    const maxAnswer = 28 * 1024;
    let line = "";
    let bytes = 0;
    let stderr = "";
    let sessionId: string | undefined;
    let answer: string | undefined;
    let error: string | undefined;
    let turnError = "";
    let completed = false;
    let measured: Outcome["usage"];
    let reportedReroute: string | undefined;
    let truncated = false;
    let requested: Outcome["state"] | undefined;
    let termination: Promise<void> | undefined;
    let watchdog: NodeJS.Timeout | undefined;
    let settled = false;

    function finish(code: number | null) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      clearTimeout(watchdog);
      const ok = code === 0 && completed && answer !== undefined && sessionId !== undefined
        && (!options.resume || sessionId === options.resume);
      const diagnostic = !ok && !requested && (!error || error === "CODEX_TURN_FAILED")
        ? diagnoseCodexFailure(stderr + "\n" + turnError) : undefined;
      if (!ok && !requested) error = diagnostic?.error ?? error ?? "CODEX_DID_NOT_COMPLETE";
      resolve({ state: requested || (ok ? "completed" : "failed"), exitCode: code,
        sessionId, answer, truncated, error, errorDetail: error === "CODEX_TERMINATION_UNCONFIRMED"
          ? (child.exitCode !== null || child.signalCode !== null
            ? "The launched process exited. Descendant shutdown could not be verified."
            : "Exit of the launched process and its descendants could not be verified.")
          : diagnostic?.errorDetail, usage: measured, durableSession: !!sessionId, reportedReroute });
    }

    function stop(state: Outcome["state"], reason: string) {
      if (requested) return;
      requested = state;
      error = reason;
      if (child instanceof JobProcess || child.pid) {
        termination = (child instanceof JobProcess ? child.stop() : finishTree(child)).then((stopped) => {
          if (!stopped) {
            requested = "failed";
            error = "CODEX_TERMINATION_UNCONFIRMED";
          }
        });
        watchdog = setTimeout(() => {
          error = "CODEX_TERMINATION_UNCONFIRMED";
          requested = "failed";
          child.stdout.destroy();
          child.stderr.destroy();
          child.stdin.destroy();
          child.unref();
          finish(null);
        }, 7000);
      }
    }

    function onLine(value: string) {
      let event;
      try { event = JSON.parse(value); } catch { return; }
      if (!event || typeof event !== "object") return;
      switch (event.type) {
        case "thread.started":
          if (uuid.safeParse(event.thread_id).success) sessionId = event.thread_id;
          break;
        case "turn.completed":
          completed = true;
          measured = cliUsage(event.usage);
          break;
        case "error":
        case "turn.failed": {
          const message = event.message ?? event.error?.message;
          if (typeof message === "string" && turnError.length < 4096) turnError += "\n" + message.slice(0, 4096 - turnError.length);
          if (typeof message === "string" && /usage limit|rate limit|too many requests|quota exceeded/i.test(message)) {
            error = "CODEX_USAGE_OR_RATE_LIMIT_REPORTED";
          } else if (event.type === "turn.failed" && !error) {
            error = "CODEX_TURN_FAILED";
          }
          break;
        }
        case "item.completed":
          if (event.item?.type === "error" && typeof event.item.message === "string") {
            const match = /^model rerouted: [A-Za-z0-9._:-]{1,128} -> ([A-Za-z0-9._:-]{1,128}) \(/.exec(event.item.message);
            if (match) reportedReroute = match[1];
          }
          if (event.item?.type === "agent_message" && typeof event.item.text === "string") {
            const safe = redact(event.item.text);
            truncated = safe.length > maxAnswer;
            answer = safe.slice(0, maxAnswer);
          }
          break;
      }
      if (["thread.started", "turn.started", "turn.completed", "turn.failed", "item.started", "item.updated", "item.completed"].includes(event.type)) {
        try {
          options.progress(event.type, sessionId, event.type === "item.completed" && event.item?.type === "agent_message" ? answer?.slice(0, 2048) : undefined);
        } catch {
          stop("failed", "BRIDGE_STATE_UNAVAILABLE");
        }
      }
    }

    const timer = options.timeoutMs === null ? undefined : setTimeout(() => stop("timed_out", "CODEX_TIMEOUT"), options.timeoutMs);
    const poll = setInterval(() => {
      try {
        if (options.cancelled()) stop("cancelled", "CANCEL_REQUESTED");
      } catch {
        stop("failed", "BRIDGE_STATE_UNAVAILABLE");
      }
    }, 250);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (requested) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > 12 * 1024 * 1024) return stop("failed", "CODEX_OUTPUT_LIMIT");
      const lines = (line + chunk).split("\n");
      line = lines.pop()!;
      if (line.length > maxLine || lines.some((entry) => entry.length > maxLine)) {
        return stop("failed", "CODEX_EVENT_LIMIT");
      }
      for (const entry of lines) onLine(entry);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < 12 * 1024) stderr += chunk.slice(0, 12 * 1024 - stderr.length);
    });
    child.stdin.on("error", () => { /* exit status is reported from close */ });
    child.on("error", () => { if (!requested) error = "CODEX_SPAWN_FAILED"; });
    child.on("close", async (code: number | null) => {
      await termination;
      if (child instanceof JobProcess && !child.shutdownConfirmed) {
        requested = "failed";
        error = "CODEX_TERMINATION_UNCONFIRMED";
      }
      if (line && !requested) onLine(line);
      finish(code);
    });
    child.stdin.end(options.prompt);
  });
}
