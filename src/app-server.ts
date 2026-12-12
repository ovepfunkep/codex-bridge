import { writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { profileStorageArgs, cli, codexEnvironment, codexSystemEnvironment, env, repositoryGitSettings, restrictedSettings } from "./codex.js";
import { finishTree } from "./process-tree.js";
import { JobProcess, windowsJobLauncher, type BridgeChild } from "./supervised-process.js";
import { requireProfileCredentials, type CodexProfile } from "./profiles.js";
import { verifyServerAccount } from "./account.js";
import { BridgeError, redact, samePath } from "./projects.js";

type Message = { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: unknown };
type CommandProcess = { executable?: string; home: string; settings: string[] };
type ReviewSettings = { git: string; model?: string; reasoningEffort?: string };
type PendingCall = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void };

export class AppServer {
  private child: BridgeChild;
  private nextId = 1;
  private calls = new Map<number, PendingCall>();
  private buffer = "";
  private bytes = 0;
  private closed = false;
  private protocolFailure = false;
  private closeResult: Promise<number | null>;
  private readonly diagnosticsHome?: string;
  onNotification?: (method: string, params: unknown) => void;
  onLoss?: () => void;
  readonly signal: AbortSignal;

  static async launch(cwd: string, write: boolean, signal: AbortSignal, profile: CodexProfile | CommandProcess,
    review?: ReviewSettings) {
    const launch = await windowsJobLauncher();
    signal.throwIfAborted();
    return new AppServer(launch, cwd, write, signal, profile, review);
  }

  private constructor(launch: Awaited<ReturnType<typeof windowsJobLauncher>>, cwd: string, write: boolean, signal: AbortSignal, profile: CodexProfile | CommandProcess,
    review?: ReviewSettings) {
    const commandOnly = "settings" in profile;
    this.diagnosticsHome = commandOnly ? profile.home : undefined;
    const executable = commandOnly ? profile.executable ?? cli : cli;
    if (((commandOnly && profile.executable) || process.env.CODEX_BRIDGE_CLI) && !isAbsolute(executable)) throw new BridgeError("Invalid Codex executable path.");
    const settings = commandOnly ? profile.settings : [...restrictedSettings(cwd, write), ...profileStorageArgs(profile)];
    const environment: NodeJS.ProcessEnv = commandOnly ? { CODEX_HOME: profile.home, ...codexSystemEnvironment(),
      LOCALAPPDATA: env.LOCALAPPDATA, TEMP: env.TEMP, TMP: env.TMP,
      ...(!isAbsolute(executable) && {PATH:env.PATH}) } : codexEnvironment(profile);
    if (review && !commandOnly) {
      settings.push(...repositoryGitSettings(review.git, environment), "-c", "features.skill_search=false");
      if (review.model) settings.push("-c", "review_model=" + JSON.stringify(review.model));
      if (review.reasoningEffort) settings.push("-c", "model_reasoning_effort=" + JSON.stringify(review.reasoningEffort));
    } else settings.push("-c", "features.shell_tool=false");
    this.signal = signal;
    this.child = launch(executable,[...settings,"app-server","--listen","stdio://"],{cwd,env:environment});
    this.child.stdout.setEncoding("utf8").on("data", (data: string) => this.receive(data));
    this.child.stderr.resume();
    this.child.stdin.on("error", () => this.rejectAll());
    this.child.on("error", () => this.rejectAll());
    this.closeResult = new Promise((resolve) => {
      this.child.once("close", (code: number | null) => {
        this.closed = true;
        this.rejectAll();
        this.onLoss?.();
        resolve(code);
      });
    });
    this.signal.addEventListener("abort", this.abortCalls, { once: true });
  }

  private abortCalls = () => this.rejectAll();

  private rejectAll() {
    for (const call of this.calls.values()) call.reject(new BridgeError("Codex App Server closed or was interrupted."));
    this.calls.clear();
  }

  private write(message: Message) {
    if (!this.closed && !this.child.stdin.destroyed) {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    }
  }

  private receive(data: string) {
    if (this.protocolFailure) return;
    this.bytes += Buffer.byteLength(data);
    if (this.bytes > 12 * 1024 * 1024) {
      this.protocolFailure = true;
      this.rejectAll();
      this.onLoss?.();
      return;
    }
    const lines = (this.buffer + data).split("\n");
    this.buffer = lines.pop()!;
    if (this.buffer.length > 512 * 1024 || lines.some((line) => line.length > 512 * 1024)) {
      this.protocolFailure = true;
      this.rejectAll();
      this.onLoss?.();
      return;
    }
    for (const line of lines) {
      let message: Message;
      try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== "object") continue;
      if (message.method && message.id !== undefined) {
        this.write({ id: message.id, error: { code: -32601, message: "Bridge disallows server-initiated requests." } });
      } else if (message.method) {
        this.onNotification?.(message.method, message.params);
      } else if (typeof message.id === "number") {
        const call = this.calls.get(message.id);
        this.calls.delete(message.id);
        if (message.error && call) {
          const rejection = z.object({ code: z.number().int(), message: z.string() }).safeParse(message.error);
          if (this.diagnosticsHome && rejection.success) {
            try {
              writeFileSync(join(this.diagnosticsHome, "bridge-rpc-rejection.json"), JSON.stringify({
                method: call.method, code: rejection.data.code, message: redact(rejection.data.message).slice(0, 800),
              }), { mode: 0o600, flag: "wx" });
            } catch { /* The rejection still reaches the caller if local logging fails. */ }
          }
          const detail = rejection.success ? " (" + call.method + ", RPC " + rejection.data.code + ")" : "";
          call.reject(new BridgeError("Codex App Server rejected the operation" + detail + "."));
        } else call?.resolve(message.result);
      }
    }
  }

  async initialize(experimental = true) {
    await this.request("initialize", {
      clientInfo: { name: "codex-bridge", version: "1.3.0" },
      ...(experimental ? { capabilities: { experimentalApi: true } } : {}),
    });
    this.write({ method: "initialized" });
  }

  request(method: string, params: object): Promise<unknown> {
    if (this.closed || this.protocolFailure || this.signal.aborted) {
      return Promise.reject(new BridgeError("Codex App Server is unavailable."));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.calls.set(id, { method, resolve, reject });
      this.write({ id, method, params });
    });
  }

  interrupt(threadId: string, turnId: string) {
    this.write({ id: this.nextId++, method: "turn/interrupt", params: { threadId, turnId } });
  }

  async close(force = false, protocolFinished?: () => boolean) {
    this.signal.removeEventListener("abort", this.abortCalls);
    this.child.stdin.end();
    const first = await this.waitForClose(force ? 1200 : 3000);
    if (first.closed) return { confirmed: this.child instanceof JobProcess ? this.child.shutdownConfirmed :
      !force || (first.code === 0 && protocolFinished?.() === true), exitCode: first.code };
    const stopped = await (this.child instanceof JobProcess ? this.child.stop() : finishTree(this.child));
    const final = await this.waitForClose(4000);
    if (!final.closed) {
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      this.child.unref();
    }
    return { confirmed: Boolean(stopped && final.closed), exitCode: final.code };
  }

  private async waitForClose(timeoutMs: number) {
    const timer = new AbortController();
    try {
      return await Promise.race([
        this.closeResult.then((code) => ({ closed: true, code })),
        delay(timeoutMs, { closed: false, code: null }, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
    }
  }
}

export async function withAppServer<T>(cwd: string, profile: CodexProfile, operation: (server: AppServer) => Promise<T>) {
  await requireProfileCredentials(profile);
  const server = await AppServer.launch(cwd, false, AbortSignal.timeout(12_000), profile);
  try {
    await server.initialize();
    return await operation(server);
  } finally {
    await server.close();
  }
}

export async function prepareFork(cwd: string, profile: CodexProfile, sourceSessionId: string, lastTurnId: string): Promise<string> {
  return withAppServer(cwd, profile, async (app) => {
    await verifyServerAccount(app, profile);
    const result = z.object({
      thread: z.object({ id: z.uuid(), forkedFromId: z.uuid() }), cwd: z.string(), approvalPolicy: z.literal("never"),
      activePermissionProfile: z.object({ id: z.literal("bridge"), extends: z.null() }),
    }).parse(await app.request("thread/fork", {
      threadId: sourceSessionId, lastTurnId, cwd, runtimeWorkspaceRoots: [cwd],
      permissions: "bridge", approvalPolicy: "never", excludeTurns: true, ephemeral: false,
    }));
    if (!samePath(result.cwd, cwd) || result.thread.id === sourceSessionId || result.thread.forkedFromId !== sourceSessionId) {
      throw new BridgeError("The App Server did not confirm a separate fork in the requested working copy.");
    }
    return result.thread.id;
  });
}

