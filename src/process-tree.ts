import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// Registration syntax only. A native launcher must check the physical path,
// effective write access, image identity, and digest before creating a process.
export function isWindowsJobSupervisorPath(path: string): boolean {
  if (path.length > 259 || !/^[a-z]:\\/i.test(path)) return false;
  const parts = path.slice(3).split("\\");
  return parts.at(-1)?.toLowerCase() === "windowsjobsupervisor.exe" && parts.every(part =>
    part.length > 0 && !/[^a-z0-9_(). -]|^ |[. ]$/i.test(part) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(part));
}

export const windowsJobFrameBytes = 64;
const jobProtocolVersion = 1;
const noToken = "0".repeat(32);
const ready = 1, stop = 2, stopped = 3, drained = 4;

type JobBinding = Readonly<{ launchId: string; jobId: string; rootPid: number }>;

function parseJobFrame(frame: Buffer, kind: number) {
  if (frame.length !== windowsJobFrameBytes || frame[0] !== jobProtocolVersion || frame[1] !== kind ||
      frame.readUInt16LE(2) !== 0 || frame.readUInt32LE(60) !== 0) return null;
  const launchId = frame.toString("hex", 4, 20);
  const jobId = frame.toString("hex", 20, 36);
  const rootPid = frame.readUInt32LE(52);
  if (launchId === noToken || jobId === noToken || rootPid === 0) return null;
  return { launchId, jobId, rootPid, stopId: frame.toString("hex", 36, 52), exitCode: frame.readUInt32LE(56) };
}

// These functions validate wire data. Receipt authority requires the future
// authenticated native transport and its launch and shutdown lifecycle checks.
export function parseWindowsJobReady(frame: Buffer, launchId: string): JobBinding | null {
  const message = parseJobFrame(frame, ready);
  if (!message || message.launchId !== launchId || message.stopId !== noToken || message.exitCode !== 0) return null;
  return { launchId, jobId: message.jobId, rootPid: message.rootPid };
}

export function encodeWindowsJobStop(binding: JobBinding, stopId: string): Buffer {
  if (!Number.isInteger(binding.rootPid) || binding.rootPid < 1 || binding.rootPid > 0xffffffff) {
    throw new Error("Invalid Windows job root PID.");
  }
  for (const id of [binding.launchId, binding.jobId, stopId]) {
    if (id.length !== 32 || /[^a-f0-9]/.test(id) || id === noToken) throw new Error("Invalid Windows job token.");
  }
  const frame = Buffer.alloc(windowsJobFrameBytes);
  frame[0] = jobProtocolVersion;
  frame[1] = stop;
  frame.write(binding.launchId, 4, 16, "hex");
  frame.write(binding.jobId, 20, 16, "hex");
  frame.write(stopId, 36, 16, "hex");
  frame.writeUInt32LE(binding.rootPid, 52);
  return frame;
}

export function parseWindowsJobExit(frame: Buffer, binding: JobBinding, stopId?: string): { exitCode: number } | null {
  const message = parseJobFrame(frame, stopId === undefined ? drained : stopped);
  if (!message || message.launchId !== binding.launchId || message.jobId !== binding.jobId ||
      message.rootPid !== binding.rootPid || message.stopId !== (stopId ?? noToken) || stopId === noToken) return null;
  return { exitCode: message.exitCode };
}

// POSIX callers spawn a detached process group. Windows ChildProcess.kill uses
// the original process handle. Node exposes no corresponding Windows job handle.
export async function finishTree(child: ChildProcess): Promise<boolean> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return false;
  if (process.platform === "win32") {
    try { child.kill("SIGKILL"); } catch { /* The caller retains the recovery hold. */ }
    return false;
  }
  try { process.kill(-pid, "SIGKILL"); }
  catch { return false; }
  // Only probe after signalling. Never send another signal to a recycled ID.
  for (let attempt = 0; attempt < 40; attempt++) {
    try { process.kill(-pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    await delay(50);
  }
  return false;
}
