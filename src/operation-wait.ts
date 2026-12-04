import { BridgeError } from "./projects.js";

export const maxWaitMs = 15_000;
const remoteWorkerRefreshMs = 1500;
const listeners = new Map<string, Set<() => void>>();
let activeWaiters = 0;

export function operationChanged(key: string) {
  for (const listener of listeners.get(key) ?? []) listener();
}

type Observation<T> = { value: T; pending: boolean; local: boolean };

export async function waitForOperation<T>(key: string, timeoutMs: number, signal: AbortSignal,
  read: () => Observation<T> | Promise<Observation<T>>) {
  if (activeWaiters >= 64) throw new BridgeError("Too many concurrent wait requests.");
  const deadline = performance.now() + timeoutMs;
  const group = listeners.get(key) ?? new Set();
  let changed = false;
  let wake: (() => void) | undefined;
  const notify = () => { changed = true; wake?.(); };
  group.add(notify);
  listeners.set(key, group);
  activeWaiters += 1;
  signal.addEventListener("abort", notify, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      changed = false;
      const snapshot = await read();
      signal.throwIfAborted();
      const remaining = deadline - performance.now();
      if (!snapshot.pending || remaining <= 0) return { snapshot: snapshot.value, waitTimedOut: snapshot.pending };
      if (changed) continue;
      // Other Bridge processes share the database but cannot emit in-process completion events.
      const duration = snapshot.local ? remaining : Math.min(remaining, remoteWorkerRefreshMs);
      let timer: NodeJS.Timeout | undefined;
      try {
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, Math.ceil(duration));
        });
      } finally {
        clearTimeout(timer);
        wake = undefined;
      }
    }
  } finally {
    signal.removeEventListener("abort", notify);
    group.delete(notify);
    if (!group.size) listeners.delete(key);
    activeWaiters -= 1;
  }
}
