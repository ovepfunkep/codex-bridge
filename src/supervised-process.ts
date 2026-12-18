import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { BridgeDiagnosticError, configuration } from "./projects.js";

type LaunchOptions = { cwd: string; env: NodeJS.ProcessEnv };
type Pin = { executable: string; checksum: string };
type NativeResult = { state: "running" | "stopped" | "drained" | "unconfirmed"; exitCode?: number };
type NativeAdapter = {
  launch(helper: string, pin: string, application: string, command: string, cwd: string, env: Buffer): object;
  poll(session: object): NativeResult;
  stop(session: object): void;
  readOutput(session: object, stream: 1 | 2): Buffer | null;
  writeInput(session: object, chunk: Buffer): Promise<void>;
  closeInput(session: object): void;
  abandon(session: object): void;
};
declare const BRIDGE_WINDOWS_JOB_ADDON_SHA256: string;

export function windowsJobAddonDigest() {
  return typeof BRIDGE_WINDOWS_JOB_ADDON_SHA256 === "string" ? BRIDGE_WINDOWS_JOB_ADDON_SHA256 : "";
}

function pinnedAdapter(): NativeAdapter {
  const checksum = windowsJobAddonDigest();
  const path = fileURLToPath(new URL("./windows-job-host.node", import.meta.url));
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || realpathSync(path).toLowerCase() !== path.toLowerCase() ||
      !/^[a-f0-9]{64}$/.test(checksum) || createHash("sha256").update(readFileSync(path)).digest("hex") !== checksum) {
    throw new Error("Unverified Windows Job adapter");
  }
  return createRequire(import.meta.url)(path) as NativeAdapter;
}

// Match the quoting used by the normal Windows process launcher. Backslashes
// are escaped before an embedded quote and doubled at the end of a quoted arg.
function quote(arg: string) {
  if (!arg.includes("\0") && arg && !/[\t "]/.test(arg)) return arg;
  if (arg.includes("\0")) throw new BridgeDiagnosticError("WINDOWS_JOB_INVALID_ARGUMENT","codex_launch","A launch argument contains a null character. No process was started.");
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&") + '"';
}

function environmentBlock(env: NodeJS.ProcessEnv) {
  const sorted = Object.keys(env).filter(key => env[key] !== undefined).sort((a,b) => {
    const first = a.toUpperCase(), second = b.toUpperCase();
    return first < second ? -1 : first > second ? 1 : a < b ? -1 : a === b ? 0 : 1;
  });
  const entries = new Map<string,string>();
  for (const key of sorted) {
    if (!key || /[=\0]/.test(key) || env[key]!.includes("\0"))
      throw new BridgeDiagnosticError("WINDOWS_JOB_INVALID_ENVIRONMENT","codex_launch","The child environment is malformed. No process was started.");
    const folded = key.toUpperCase();
    if (!entries.has(folded)) entries.set(folded, key + "=" + env[key]);
  }
  return Buffer.from([...entries.values()].join("\0")+"\0\0","utf16le");
}

export class JobProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  exitCode: number | null = null;
  readonly signalCode = null;
  shutdownConfirmed = false;
  private resolveCompletion!: (confirmed: boolean) => void;
  private readonly completion = new Promise<boolean>(resolve => { this.resolveCompletion = resolve; });
  private timer: NodeJS.Timeout;
  private finished = false;
  private readonly open = [true, true];
  private readonly session: object;

  constructor(private readonly adapter: NativeAdapter, pin: Pin, executable: string, args: string[], options: LaunchOptions) {
    super();
    if (!isAbsolute(executable))
      throw new BridgeDiagnosticError("WINDOWS_JOB_INVALID_EXECUTABLE","codex_launch","The supervised executable must have an absolute path. No process was started.");
    const application = resolve(executable);
    const command = [executable,...args].map(quote).join(" ");
    if (command.length > 32_766) {
      throw new BridgeDiagnosticError("WINDOWS_JOB_COMMAND_LINE_TOO_LONG","codex_launch",
        `The Windows command line exceeds its limit (${command.length} UTF-16 code units, maximum 32766). No process was started.`);
    }
    this.session = adapter.launch(pin.executable,pin.checksum,application,command,resolve(options.cwd),environmentBlock(options.env));
    this.stdin = new Writable({
      write: (data: Buffer, _encoding, callback) => {
        this.write(data).then(() => callback(), callback);
      },
      final: callback => {
        try { this.adapter.closeInput(this.session); callback(); }
        catch { callback(new Error("Windows Job stdin could not close")); }
      },
    });
    this.timer = setInterval(() => this.tick(),10);
  }

  private async write(data: Buffer) {
    for (let offset=0;offset<data.length;offset+=16384) {
      await this.adapter.writeInput(this.session,data.subarray(offset,offset+16384));
    }
  }

  private drain(stream: PassThrough, id: 1 | 2) {
    if (!this.open[id-1] || stream.destroyed || stream.writableLength >= stream.writableHighWaterMark) return;
    const data = this.adapter.readOutput(this.session,id);
    if (data === null) {
      this.open[id-1] = false;
      stream.end();
    } else if (data.length) stream.write(data);
  }

  private tick() {
    try {
      this.drain(this.stdout,1);
      this.drain(this.stderr,2);
      const result = this.adapter.poll(this.session);
      if (result.state === "running") return;
      if (result.state === "unconfirmed") { this.finish(false,null); return; }
      this.shutdownConfirmed = true;
      this.resolveCompletion(true);
      if (!this.open.some(Boolean)) this.finish(true,result.exitCode ?? null);
    } catch { this.finish(this.shutdownConfirmed,null); }
  }

  private finish(confirmed: boolean, code: number | null) {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    if (!confirmed) this.adapter.abandon(this.session);
    this.shutdownConfirmed = confirmed;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.resolveCompletion(confirmed);
    this.emit("close",code);
  }

  async stop() {
    if (this.finished || this.shutdownConfirmed) return this.shutdownConfirmed;
    try { this.adapter.stop(this.session); } catch { this.finish(false,null); }
    return this.completion;
  }

  unref() {
    if (!this.finished) this.finish(this.shutdownConfirmed,null);
  }
}

export type BridgeChild = ChildProcessWithoutNullStreams | JobProcess;

export async function windowsJobLauncher() {
  const pin = process.platform === "win32" ? (await configuration()).windowsJobSupervisor : undefined;
  return (executable: string, args: string[], options: LaunchOptions): BridgeChild => {
    if (!pin) return spawn(executable,args,{...options,stdio:"pipe",shell:false,windowsHide:true,detached:process.platform!=="win32"});
    let adapter: NativeAdapter;
    try { adapter = pinnedAdapter(); }
    catch {
      throw new BridgeDiagnosticError("WINDOWS_JOB_ADAPTER_UNAVAILABLE_BEFORE_LAUNCH","codex_launch",
        "The pinned Windows Job adapter could not load. No process was started.");
    }
    try { return new JobProcess(adapter,pin,executable,args,options); }
    catch (error) {
      if (error instanceof BridgeDiagnosticError) throw error;
      const rejected = error instanceof Error && "code" in error && error.code === "WINDOWS_JOB_HOST_REJECTED";
      throw new BridgeDiagnosticError("WINDOWS_JOB_SUPERVISOR_UNAVAILABLE","codex_launch",
        rejected ? "The pinned Windows Job host rejected launch or did not confirm the READY handshake." :
          "The pinned Windows Job launch failed before readiness could be confirmed.",
        rejected ? "WINDOWS_JOB_HOST_REJECTED" : undefined);
    }
  };
}
