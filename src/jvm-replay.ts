import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";

export const privateJvmRecipe = "private-jvm-replay";
export const privateReplayTimeoutSeconds = 60;
export const privateReplayRoles = ["jpeg", "expectations"] as const;
export type PrivateReplayRole = typeof privateReplayRoles[number];
export const privateReplayByteLimits = { jpeg: 8 * 1024 * 1024, expectations: 256 * 1024 } as const;

type InputPin = { inputId: string; sha256: string; bytes: number; expires: number };
type ReplayPins = { imageId: string; jdkVersion: string; harnessSha256: string };
type Registration = ReplayPins & {
  checkId: string; sourceHash: string; sourcePaths: readonly string[];
  inputs: Record<PrivateReplayRole, InputPin>;
};
type Approval = InputPin & { projectId: string; privateReplayRole: PrivateReplayRole };
type Source = { paths: readonly string[]; hash: string };
const sha256 = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const identifier = /^[a-z][a-z0-9-]{0,47}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
export const isPrivateReplayJdkVersion = (value: string) => value.length <= 40 &&
  /^[1-9][0-9]*(?:(?:\.(?:0|[1-9][0-9]*)){0,2}\.[1-9][0-9]*)?\+(?:0|[1-9][0-9]*)(?:-LTS)?$/.test(value);
const javaPath = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_.-]*\.java$/;
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function validReplayPins(pins: ReplayPins) {
  return imageId.test(pins.imageId) && isPrivateReplayJdkVersion(pins.jdkVersion) && sha256.test(pins.harnessSha256);
}

export function privateReplaySourceMatches(registration: Registration, source: Source) {
  const expected = registration.sourcePaths;
  return expected.length > 0 && expected.length <= 64 && expected.length === source.paths.length &&
    expected.every(path => path.length <= 240 && javaPath.test(path) &&
      !/(?:^|\/)artifacts\/|\.\//i.test(path)) &&
    new Set(expected.map(path => path.toLowerCase())).size === expected.length &&
    sha256.test(registration.sourceHash) && registration.sourceHash === source.hash &&
    new Set(source.paths).size === expected.length && expected.every(path => source.paths.includes(path));
}

function pinFields({ inputId, sha256, bytes, expires }: InputPin) {
  return [inputId, sha256, bytes, expires] as const;
}

export function privateReplayApprovalsMatch(projectId: string, registration: Pick<Registration, "inputs">,
  approvals: readonly Approval[], now = Date.now()) {
  const { inputs } = registration;
  return identifier.test(projectId) && Number.isSafeInteger(now) && now >= 0 &&
    approvals.length === privateReplayRoles.length && inputs.jpeg.inputId !== inputs.expectations.inputId &&
    privateReplayRoles.every(role => {
      const pin = inputs[role];
      const approval = approvals.find(candidate => candidate.privateReplayRole === role);
      return uuid.test(pin.inputId) && sha256.test(pin.sha256) && Number.isSafeInteger(pin.bytes) &&
        pin.bytes > 0 && pin.bytes <= privateReplayByteLimits[role] && Number.isSafeInteger(pin.expires) &&
        pin.expires > now && approval?.projectId === projectId && approval.inputId === pin.inputId &&
        approval.sha256 === pin.sha256 && approval.bytes === pin.bytes && approval.expires === pin.expires;
    });
}

export function bindPrivateReplay(taskId: string, projectId: string, checkId: string, registration: Registration,
  source: Source, approvals: readonly Approval[], now = Date.now()) {
  if (!uuid.test(taskId) || !identifier.test(checkId) || checkId !== registration.checkId || !validReplayPins(registration) ||
      !privateReplaySourceMatches(registration, source) || !privateReplayApprovalsMatch(projectId, registration, approvals, now))
    return null;
  const inputs = Object.freeze({
    jpeg: Object.freeze({ ...registration.inputs.jpeg }),
    expectations: Object.freeze({ ...registration.inputs.expectations }),
  });
  const registrationHash = hash(JSON.stringify([privateJvmRecipe, checkId, registration.imageId, registration.jdkVersion,
    registration.harnessSha256, registration.sourceHash, [...registration.sourcePaths].sort(),
    ...privateReplayRoles.map(role => [role, ...pinFields(inputs[role])])]));
  return Object.freeze({ authorization: "owner_registered_private_jvm_replay" as const, taskId, projectId, checkId,
    sourceHash: source.hash, inputs, registrationHash, bindingHash: hash(JSON.stringify([taskId, projectId, registrationHash])) });
}

type ReplayBinding = NonNullable<ReturnType<typeof bindPrivateReplay>>;

export function privateReplayBytesMatch(binding: ReplayBinding | null, staged: readonly { approval: Approval; bytes: Buffer }[],
  now = Date.now()) {
  return !!binding && privateReplayApprovalsMatch(binding.projectId, binding, staged.map(entry => entry.approval), now) &&
    staged.every(({ approval, bytes }) => Buffer.isBuffer(bytes) && bytes.length === approval.bytes && hash(bytes) === approval.sha256);
}

const passedFrame = Buffer.from('{"status":"passed"}');
const failedFrame = Buffer.from('{"status":"failed"}');

// A format validator only. The private path has no producer, transport or receipt publication.
export function privateReplayReceipt(binding: ReplayBinding | null, frame: Buffer, cleanupConfirmed: boolean) {
  if (!binding || cleanupConfirmed !== true || !Buffer.isBuffer(frame) || frame.length !== passedFrame.length) return null;
  const status = frame.equals(passedFrame) ? "passed" : frame.equals(failedFrame) ? "failed" : null;
  return status && { status, bindingHash: binding.bindingHash };
}

// The owner installs these exact bytes in the offline image. Neither the source
// manifest nor the fixture paths below can be selected by a caller.
export const syntheticJvmHarness = `#!/bin/sh
set -eu
exec >/dev/null 2>&1
version="$1"
settings=$(/opt/rc43/jdk/bin/java -XX:-UsePerfData -XX:ActiveProcessorCount=1 -Xmx128m -XshowSettings:properties -version 2>&1)
printf '%s\\n' "$settings" | /usr/bin/grep -Fqx "    java.runtime.version = $version"
[ "$(/opt/rc43/jdk/bin/javac -J-XX:-UsePerfData -version 2>&1)" = "javac \${version%%+*}" ]
/bin/mkdir /scratch/empty /scratch/classes
/opt/rc43/jdk/bin/javac -J-XX:-UsePerfData -J-XX:ActiveProcessorCount=1 -J-Xmx128m -J-Djava.io.tmpdir=/scratch \\
  -proc:none -implicit:none -encoding UTF-8 -sourcepath /scratch/empty -classpath /scratch/empty \\
  -d /scratch/classes /source/ReplaySmoke.java /source/Score.java
exec /opt/rc43/jdk/bin/java -XX:-UsePerfData -XX:ActiveProcessorCount=1 -Xmx128m -Djava.io.tmpdir=/scratch \\
  -Djava.awt.headless=true -classpath /scratch/classes ReplaySmoke
`;
export const syntheticJvmHarnessSha256 = hash(syntheticJvmHarness);
const verifyAndRunHarness = `set -eu
exec >/dev/null 2>&1
file=/opt/rc43/replay-smoke.sh
actual=$(/usr/bin/sha256sum "$file")
[ "\${actual%% *}" = "$1" ]
exec /bin/sh "$file" "$2"`;
const syntheticJava = `import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import javax.imageio.ImageIO;

final class ReplaySmoke {
    public static void main(String[] args) throws Exception {
        ImageIO.setUseCache(false);
        var image = ImageIO.read(new File("/input/synthetic.jpg"));
        var expectations = Files.readString(Path.of("/input/expectations.json"));
        if (image == null || image.getWidth() != 1 || image.getHeight() != 1
                || !expectations.equals("{\\"expected\\":7}") || Score.synthetic() != 7) {
            throw new IllegalStateException();
        }
    }
}
`;
const syntheticJpegSha256 = "b879f70cac2dca989da9691b445cdd5e0370bf1274e7ec00e66a827614d65928";
export const syntheticJvmScratchName = "codex-bridge-rc43-synthetic";
type Docker = (args: string[], signal: AbortSignal) => Promise<string | null>;
const controlSignal = () => AbortSignal.timeout(8000);
const engineInfo = ["info", "--format", "{{.OSType}} {{.ID}} {{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}} {{.PidsLimit}}"];
const engineIdentity = /^linux [a-zA-Z0-9:-]{12,128} true true true true$/;
const containerId = /^[a-f0-9]{64}$/;
const oneLine = (output: string | null) => output?.replace(/\r?\n$/, "") ?? null;

type DockerPin = { executable: string; sha256: string };
type LockedExecutable = { command: string; windowsRoot?: string; available: () => Promise<boolean>; release: () => Promise<void> };
const maxDockerBytes = 128 * 1024 * 1024;
const pathMatches = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

async function lockLinuxDocker(path: string, checksum: string, signal: AbortSignal): Promise<LockedExecutable | null> {
  const owner = process.geteuid!();
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = await lstat(dir);
    if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== owner) ||
        ((stat.mode & 0o022) && !(stat.mode & 0o1000))) return null;
    if (dir === "/") break;
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let locked = false;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > maxDockerBytes || !(before.mode & 0o111n) ||
        (before.mode & 0o6022n) || (before.uid !== 0n && before.uid !== BigInt(owner))) return null;
    const command = "/proc/" + process.pid + "/fd/" + handle.fd;
    const available = async () => {
      const current = await handle.stat({ bigint: true });
      return current.nlink === 1n && current.size === before.size &&
        current.ctimeNs === before.ctimeNs && current.mtimeNs === before.mtimeNs &&
        await realpath(command).catch(() => null) === path;
    };
    const header = Buffer.alloc(4);
    await handle.read(header, 0, header.length, 0);
    if (!header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || !await available()) return null;
    const digest = createHash("sha256");
    for await (const chunk of handle.createReadStream({ start: 0, end: maxDockerBytes, autoClose: false, signal })) {
      digest.update(chunk);
    }
    if (digest.digest("hex") !== checksum || !await available()) return null;
    locked = true;
    return { command, available, release: () => handle.close() };
  } finally {
    if (!locked) await handle.close();
  }
}

// Windows Node file handles share writes and deletes. Hold native read-only
// sharing locks on every path component until all Docker control calls finish.
const windowsDockerLock = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;

public static class DockerPinLock {
    const uint ShareRead = 1, OpenExisting = 3;
    const uint ReadDirectory = 0x81, ReadFile = 0x80000000;
    const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    const uint Directory = 0x10, ReparsePoint = 0x400;

    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", ExactSpelling = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint GetDriveTypeW(string path);

    static SafeFileHandle Open(string path, bool directory, List<SafeFileHandle> locks) {
        var handle = CreateFileW(path, directory ? ReadDirectory : ReadFile, ShareRead, IntPtr.Zero,
            OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        locks.Add(handle);
        FileInfo info;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) ||
            (info.Attributes & (Directory | ReparsePoint)) != (directory ? Directory : 0u) ||
            (!directory && info.Links != 1))
            throw new IOException();
        return handle;
    }

    public static void Hold(string path, string checksum, int maxBytes) {
        var root = Path.GetPathRoot(path);
        if (GetDriveTypeW(root) != 3) throw new IOException();
        var locks = new List<SafeFileHandle>();
        try {
            var parts = path.Substring(root.Length).Split('\\');
            var current = root;
            for (int i = 0; i < parts.Length - 1; i++) {
                current = Path.Combine(current, parts[i]);
                Open(current, true, locks);
            }
            using (var stream = new FileStream(Open(path, false, locks), FileAccess.Read))
            using (var sha = SHA256.Create()) {
                if (stream.Length > maxBytes || BitConverter.ToString(sha.ComputeHash(stream))
                    .Replace("-", "").ToLowerInvariant() != checksum) throw new IOException();
                Console.Write("1");
                Console.Out.Flush();
                Console.OpenStandardInput().ReadByte();
            }
        } finally {
            foreach (var handle in locks) handle.Dispose();
        }
    }
}
'@
[DockerPinLock]::Hold($env:BRIDGE_DOCKER_PIN_PATH, $env:BRIDGE_DOCKER_PIN_SHA256, ${maxDockerBytes})
`;

async function lockWindowsDocker(path: string, checksum: string, scratch: string,
  signal: AbortSignal): Promise<LockedExecutable | null> {
  // Locate the OS PowerShell relative to the already loaded Windows kernel DLL.
  const report = process.report.getReport() as { sharedObjects?: string[] };
  const kernel = report.sharedObjects?.find(file => /\\system32\\kernel32\.dll$/i.test(file));
  if (!kernel || signal.aborted) return null;
  const system = dirname(kernel);
  const windowsRoot = dirname(system);
  const powershell = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!(await lstat(powershell)).isFile() || !pathMatches(await realpath(powershell), powershell) || signal.aborted) return null;
  const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(windowsDockerLock, "utf16le").toString("base64")], {
    shell: false, windowsHide: true, cwd: system, stdio: ["pipe", "pipe", "ignore"],
    env: { SystemRoot: windowsRoot, TEMP: scratch, TMP: scratch, PSModulePath: join(dirname(powershell), "Modules"),
      BRIDGE_DOCKER_PIN_PATH: path, BRIDGE_DOCKER_PIN_SHA256: checksum },
  });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const ready = await new Promise<boolean>(resolve => {
    const abort = () => done(false);
    const done = (result: boolean) => { signal.removeEventListener("abort", abort); resolve(result); };
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.once("data", (chunk: Buffer) => done(chunk.equals(Buffer.from("1"))));
    child.once("close", () => done(false));
    if (signal.aborted) done(false);
  });
  if (!ready || signal.aborted || !pathMatches(await realpath(path).catch(() => ""), path)) {
    child.kill("SIGKILL");
    await closed;
    return null;
  }
  return {
    command: path,
    windowsRoot,
    available: async () => child.exitCode === null && child.signalCode === null,
    release: async () => {
      const deadline = setTimeout(() => child.kill("SIGKILL"), 8000).unref();
      child.stdin.end();
      try { await closed; } finally { clearTimeout(deadline); }
    },
  };
}

async function localDocker(config: string, pin: DockerPin | undefined, signal: AbortSignal) {
  const windows = process.platform === "win32";
  if ((!windows && process.platform !== "linux") || !pin) return null;
  const { executable, sha256: checksum } = pin;
  if (!sha256.test(checksum)) return null;
  const path = windows ? executable.replaceAll("/", "\\") : executable;
  if (/[\x00-\x1f]/.test(path) || (windows ? !/^[a-z]:\\[^<>:"|?*]+\.exe$/i.test(path) ||
      path.split("\\").some(part => /[ .]$/.test(part)) : !path.startsWith("/")) ||
      path !== resolve(path) || !pathMatches(await realpath(path).catch(() => ""), path)) return null;
  const locked = await (windows ? lockWindowsDocker(path, checksum, config, signal)
    : lockLinuxDocker(path, checksum, signal)).catch(() => null);
  if (!locked) return null;
  const endpoint = windows ? "npipe:////./pipe/docker_engine" : "unix:///var/run/docker.sock";
  const env = locked.windowsRoot ? { SystemRoot: locked.windowsRoot, TEMP: config, TMP: config } : { TMPDIR: config };
  const docker: Docker = async (args, signal) => {
    if (signal.aborted || !await locked.available()) return null;
    return new Promise(resolve => {
      if (signal.aborted) { resolve(null); return; }
      const child = spawn(locked.command, ["--config", config, "--host", endpoint, ...args],
        { shell: false, windowsHide: true, cwd: config, env, stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
      const output: Buffer[] = [];
      let bytes = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= 1024) output.push(chunk);
        else child.kill("SIGKILL");
      });
      child.once("error", () => {});
      child.once("close", code => {
        resolve(code === 0 && !signal.aborted && bytes <= 1024 ? Buffer.concat(output).toString("utf8") : null);
      });
    });
  };
  return { docker, release: locked.release };
}

// Docker can omit both Config keys. index returns nil for a missing key,
// whereas len on the missing Volumes entry fails in Docker 29.
const imageInspection = '[{{json .Id}},{{json .Os}},{{json (index .Config "Volumes")}},{{json (index .Config "Healthcheck")}}]';

function acceptableImage(output: string | null, expected: string) {
  if (!output) return false;
  try {
    const metadata: unknown = JSON.parse(output);
    if (!Array.isArray(metadata) || metadata.length !== 4) return false;
    const [id, os, volumes, healthcheck] = metadata;
    return id === expected && os === "linux" && healthcheck === null &&
      (volumes === null || (typeof volumes === "object" && !Array.isArray(volumes) && Object.keys(volumes).length === 0));
  } catch { return false; }
}

const identity = "{{.Id}} {{.Image}} {{.Name}}";

async function cleanupSyntheticContainer(docker: Docker, engine: string, image: string, name: string, id: string) {
  if (oneLine(await docker(engineInfo, controlSignal())) !== engine) return false;
  const found = oneLine(await docker(["container", "inspect", "--format", identity, id], controlSignal()));
  if (found && found !== id + " " + image + " /" + name) return false;
  if (found) await docker(["container", "rm", "--force", "--volumes", id], controlSignal());
  for (const filter of ["id=" + id, "name=^/" + name + "$"]) {
    if (await docker(["container", "ls", "--all", "--filter", filter, "--format", "{{.ID}}"], controlSignal()) !== "") return false;
  }
  return oneLine(await docker(engineInfo, controlSignal())) === engine;
}

type SyntheticResult = "passed" | "failed" | "busy" | "cancelled" | "timed_out" | "engine_unavailable" |
  "image_unavailable" | "invalid_fixture_or_pins" | "unavailable" | "cleanup_pending";

// Local acceptance helper. It never uses the Bridge scheduler, project
// configuration, approval archive or files supplied as source/input paths.
// The optional transport is a test seam for Docker lifecycle regressions.
export async function runSyntheticJvmReplay(pins: ReplayPins, jpeg: Buffer, parent?: AbortSignal,
  options?: { dockerPin: DockerPin } | { testTransport: Docker }): Promise<SyntheticResult> {
  if (!validReplayPins(pins) || pins.harnessSha256 !== syntheticJvmHarnessSha256 ||
      !Buffer.isBuffer(jpeg) || jpeg.length !== 631 || hash(jpeg) !== syntheticJpegSha256) return "invalid_fixture_or_pins";
  if (parent?.aborted) return "cancelled";
  const image = pins.imageId, version = pins.jdkVersion, harness = pins.harnessSha256;
  const fixture = Buffer.from(jpeg);
  const temp = await realpath(tmpdir()).catch(() => null);
  if (!temp || /[,"\x00-\x1f]/.test(temp) || (process.platform === "win32" && !/^[a-z]:\\/i.test(temp))) return "unavailable";
  const root = join(temp, syntheticJvmScratchName);
  const acquired = await mkdir(root, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) =>
    error.code === "EEXIST" ? false : null);
  if (!acquired) return acquired === false ? "busy" : "unavailable";
  const source = join(root, "source"), inputs = join(root, "input"), config = join(root, "docker");
  const intent = join(root, "run.json");
  const name = "codex-bridge-rc43-" + randomUUID();
  const files = [
    [join(source, "ReplaySmoke.java"), syntheticJava],
    [join(source, "Score.java"), "final class Score { static int synthetic() { return 7; } }\n"],
    [join(inputs, "synthetic.jpg"), fixture],
    [join(inputs, "expectations.json"), '{"expected":7}'],
  ] as const;
  let docker: Docker | null = null, engine: string | null = null, id: string | null = null;
  let releaseDocker: (() => Promise<void>) | undefined;
  let createRequested = false;
  async function execute(): Promise<SyntheticResult> {
    await mkdir(config, { mode: 0o700 });
    const probe = () => parent ? AbortSignal.any([parent, controlSignal()]) : controlSignal();
    if (options && "testTransport" in options) {
      docker = options.testTransport;
    } else {
      const local = await localDocker(config, options?.dockerPin, probe());
      if (!local) return "engine_unavailable";
      docker = local.docker;
      releaseDocker = local.release;
    }
    engine = oneLine(await docker(engineInfo, probe()));
    if (!engine || !engineIdentity.test(engine)) return "engine_unavailable";
    const inspection = await docker(["image", "inspect", "--format", imageInspection, image], probe());
    if (!acceptableImage(inspection, image)) return "image_unavailable";
    for (const dir of [source, inputs]) await mkdir(dir, { mode: 0o755 });
    for (const [path, data] of files) await writeFile(path, data, { flag: "wx", mode: 0o644 });
    if (process.platform !== "win32") {
      for (const dir of [source, inputs]) await chmod(dir, 0o755);
      for (const [path] of files) await chmod(path, 0o644);
    }
    if (parent?.aborted) return "cancelled";
    await writeFile(intent, JSON.stringify({ engine, name, image }), { flag: "wx", mode: 0o600, flush: true });
    if (parent?.aborted) return "cancelled";
    createRequested = true;
    const created = oneLine(await docker(["container", "create", "--name", name, "--pull", "never",
      "--network", "none", "--ipc", "none", "--cgroupns", "private", "--runtime", "runc",
      "--user", "10001:10001", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--no-healthcheck", "--restart", "no", "--log-driver", "none",
      "--cpus", "1", "--memory", "512m", "--memory-swap", "512m", "--pids-limit", "64",
      "--ulimit", "core=0:0", "--ulimit", "nofile=256:256",
      "--tmpfs", "/scratch:rw,noexec,nosuid,nodev,size=32m,mode=1777", "--workdir", "/scratch",
      "--mount", "type=bind,source=" + source + ",target=/source,readonly,bind-recursive=disabled",
      "--mount", "type=bind,source=" + inputs + ",target=/input,readonly,bind-recursive=disabled",
      "--entrypoint", "/usr/bin/env", image, "-i", "PATH=/usr/bin:/bin", "LC_ALL=C", "HOME=/scratch",
      "/usr/bin/timeout", "--signal=KILL", "55s", "/bin/sh", "-c", verifyAndRunHarness, "rc43", harness, version], probe()));
    if (!created || !containerId.test(created)) return "unavailable";
    id = created;
    const expected = id + " " + image + " /" + name;
    if (oneLine(await docker(["container", "inspect", "--format", identity + " {{.State.Status}}", id], probe())) !==
        expected + " created") return "unavailable";
    if (oneLine(await docker(engineInfo, probe())) !== engine) return "engine_unavailable";
    if (parent?.aborted) return "cancelled";
    const wall = AbortSignal.timeout(privateReplayTimeoutSeconds * 1000);
    const live = parent ? AbortSignal.any([parent, wall]) : wall;
    const started = oneLine(await docker(["container", "start", id], live));
    const exited = started === id ? oneLine(await docker(["container", "wait", id], live)) : null;
    const stopped = await docker(["container", "inspect", "--format",
      identity + " {{.State.Status}} {{.State.Running}} {{.State.ExitCode}}", id], AbortSignal.any([live, controlSignal()]));
    if (parent?.aborted) return "cancelled";
    if (wall.aborted) return "timed_out";
    if (exited === null || !/^(?:0|[1-9][0-9]{0,2})$/.test(exited) || Number(exited) > 255 ||
        oneLine(stopped) !== expected + " exited false " + exited) return "unavailable";
    return exited === "0" ? "passed" : "failed";
  }

  const result = await execute().catch(() => "unavailable" as const);
  // A lost create reply may race a late container creation. Keep the intent
  // and lock even when a name lookup at this instant would be empty.
  const cleaned = !createRequested || (docker && engine && id &&
    await cleanupSyntheticContainer(docker, engine, image, name, id).catch(() => false));
  const released = await releaseDocker?.().then(() => true, () => false);
  if (!cleaned || released === false) return "cleanup_pending";
  try {
    const ignoreMissing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
    for (const [file] of files) {
      // Files are writable to the local owner, including on Windows.
      await unlink(file).catch(ignoreMissing);
    }
    for (const dir of [source, inputs, config]) await rmdir(dir).catch(ignoreMissing);
    await unlink(intent).catch(ignoreMissing);
    await rmdir(root);
  } catch { return "cleanup_pending"; }
  return parent?.aborted ? "cancelled" : result;
}
