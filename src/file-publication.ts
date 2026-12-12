import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, toNamespacedPath } from "node:path";
import { promisify } from "node:util";

// Node's Windows rename replaces the destination. Use FileRenameInformation
// with ReplaceIfExists=FALSE and handles for both the file and its parent.
// The worker receives only data through its environment, never command text.
const script = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class BridgePublication {
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint count, uint flags);
    [StructLayout(LayoutKind.Sequential)]
    struct IoStatus { public IntPtr Status, Information; }
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationFile(SafeFileHandle file, out IoStatus result, byte[] info, uint size, int kind);
    static bool Physical(SafeFileHandle file, string expected) {
        var physical = new StringBuilder(32768);
        if (file.IsInvalid) return false;
        uint length = GetFinalPathNameByHandleW(file, physical, (uint)physical.Capacity, 0);
        return length > 0 && length < physical.Capacity &&
            String.Equals(expected, physical.ToString(), StringComparison.OrdinalIgnoreCase);
    }
    static ulong Index(Info info) {
        return ((ulong)info.IndexHigh << 32) | info.IndexLow;
    }
    public static int Publish(string source, string parent, string name, ulong parentVolume, ulong parentIndex,
        ulong volume, ulong index, string hash) {
        if (name.Length == 0 || name != Path.GetFileName(name) || name.IndexOf(':') >= 0) return 1;
        // Keep the verified directory open without delete sharing through the rename.
        using (var dir = CreateFileW(parent, 0xA0, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
        using (var file = CreateFileW(source, 0x80010000, 1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
            Info directory, info;
            if (!Physical(dir, parent) || !GetFileInformationByHandle(dir, out directory) ||
                (directory.Attributes & 0x410) != 0x10 || directory.Volume != parentVolume || Index(directory) != parentIndex ||
                !Physical(file, source) || !GetFileInformationByHandle(file, out info) || info.Links != 1 ||
                (info.Attributes & 0x410) != 0 || info.Volume != volume || Index(info) != index) return 1;
            using (var stream = new FileStream(file, FileAccess.Read))
            using (var sha = SHA256.Create()) {
                var actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                if (!String.Equals(hash, actual, StringComparison.OrdinalIgnoreCase) ||
                    !Physical(dir, parent) || !Physical(file, source)) return 1;
                var bytes = Encoding.Unicode.GetBytes(name);
                // A bare name and NULL RootDirectory rename inside the source
                // handle's directory, independent of the worker's cwd.
                int lengthOffset = IntPtr.Size * 2;
                var rename = new byte[lengthOffset + 4 + bytes.Length + 2];
                BitConverter.GetBytes(bytes.Length).CopyTo(rename, lengthOffset);
                bytes.CopyTo(rename, lengthOffset + 4);
                IoStatus result;
                int status = NtSetInformationFile(file, out result, rename, (uint)rename.Length, 10);
                GC.KeepAlive(dir);
                return status == 0 ? 0 : (uint)status == 0xC0000035 ? 17 : 1;
            }
        }
    }
}
'@
exit [BridgePublication]::Publish($env:BRIDGE_STAGE, $env:BRIDGE_PARENT, $env:BRIDGE_LEAF,
    $env:BRIDGE_PARENT_VOLUME, $env:BRIDGE_PARENT_INDEX, $env:BRIDGE_VOLUME, $env:BRIDGE_INDEX, $env:BRIDGE_HASH)`;

const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

function windowsPublication(source: string, destination: string, directory: { dev: bigint; ino: bigint },
  file: { dev: bigint; ino: bigint }, hash: string) {
  if (dirname(source) !== dirname(destination)) throw new Error("Publication requires a sibling destination.");
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const cwd = join(systemRoot, "System32");
  const tool = join(cwd, "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: cwd, TEMP: process.env.TEMP, TMP: process.env.TMP,
    BRIDGE_STAGE: toNamespacedPath(source), BRIDGE_PARENT: toNamespacedPath(dirname(destination)), BRIDGE_LEAF: basename(destination),
    BRIDGE_PARENT_VOLUME: String(directory.dev), BRIDGE_PARENT_INDEX: String(directory.ino),
    BRIDGE_VOLUME: String(file.dev), BRIDGE_INDEX: String(file.ino), BRIDGE_HASH: hash };
  const options = { cwd, env, windowsHide: true, timeout: 15_000, maxBuffer: 8192 };
  function failure(code: unknown): never {
    if (code === 17) throw Object.assign(new Error("Publication destination exists."), { code: "EEXIST" });
    throw new Error("Windows could not publish the verified file exclusively.");
  }
  return {
    async move() {
      try { await promisify(execFile)(tool, args, options); }
      catch (error) { failure((error as NodeJS.ErrnoException).code); }
    },
    moveSync() {
      const result = spawnSync(tool, args, options);
      if (result.status !== 0) failure(result.status);
    },
  };
}

// Keep partial writes private and never replace an occupied name. The optional
// synchronous commit keeps a workspace revision check and publication in its
// existing SQLite transaction.
export async function publishFile(destination: string, content: Buffer | string | ((file: FileHandle) => Promise<void>),
  checksum: string, options: { mode?: number; authorize?: () => Promise<void>; transaction?: (publish: () => void) => void } = {}) {
  const parent = dirname(destination);
  const physical = (path: string) => isAbsolute(path) && relative(path, realpathSync.native(path)) === "";
  if (!/^[a-f0-9]{64}$/.test(checksum) || !physical(parent)) throw new Error("Invalid publication destination or checksum.");
  const directory = lstatSync(parent, { bigint: true });
  if (!directory.isDirectory()) throw new Error("Publication requires a physical directory.");
  const stage = join(parent, ".bridge-" + randomUUID() + ".tmp");
  const file = await open(stage, "wx+", options.mode ?? 0o600).catch(() => { throw new Error("Could not create a private staging file."); });
  let closed = false;
  let identity: { dev: bigint; ino: bigint } | undefined;
  function sameParent() {
    const now = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    return now?.isDirectory() && now.dev === directory.dev && now.ino === directory.ino && physical(parent);
  }
  function owned(path: string) {
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return identity && now?.isFile() && now.dev === identity.dev && now.ino === identity.ino;
  }
  try {
    const opened = await file.stat({ bigint: true });
    identity = opened;
    if (!sameParent() || !owned(stage) || opened.nlink !== 1n || !physical(stage)) throw new Error("Publication input changed.");
    if (typeof content === "function") await content(file);
    else await file.writeFile(content);
    await file.sync();
    const stored = createHash("sha256");
    const block = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    const complete = await file.stat({ bigint: true });
    while (position < complete.size) {
      const { bytesRead } = await file.read(block, 0, block.length, position);
      if (!bytesRead) throw new Error("Incomplete staging file.");
      stored.update(block.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (stored.digest("hex") !== checksum) throw new Error("Staging checksum mismatch.");
    await file.close();
    closed = true;
    await options.authorize?.();
    function verifyInput() {
      const current = lstatSync(stage, { bigint: true });
      if (!sameParent() || !owned(stage) || current.nlink !== 1n || current.size !== complete.size ||
          current.ctimeNs !== complete.ctimeNs || !physical(stage)) throw new Error("Publication input changed.");
    }
    function link() {
      linkSync(stage, destination);
      if (!sameParent() || !owned(stage) || !owned(destination) || lstatSync(stage).nlink !== 2)
        throw new Error("Publication link identity changed.");
      unlinkSync(stage);
    }
    function verify() {
      if (!sameParent() || !owned(destination) || lstatSync(destination).nlink !== 1 || !physical(destination))
        throw new Error("Published file identity changed.");
    }
    const move = process.platform === "win32" ? windowsPublication(stage, destination, directory, opened, checksum) : undefined;
    if (options.transaction) {
      options.transaction(() => {
        verifyInput();
        if (move) move.moveSync();
        else link();
        verify();
      });
    } else {
      verifyInput();
      if (move) await move.move();
      else link();
      verify();
    }
  } finally {
    if (!closed) await file.close();
    if (sameParent() && owned(stage)) unlinkSync(stage);
  }
}
