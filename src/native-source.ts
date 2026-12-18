import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

export const nativeCodeSuffix = /\.(?:c|h|cpp|hpp|cc|cxx|hh|inc)$/i;
export const cmakePath = /(?:\.cmake|(?:^|\/)CMakeLists\.txt)$/i;
const checksumManifest = /(?:^|\/)SHA256SUMS$/i;

export function nativeProjectText(path: string) {
  return nativeCodeSuffix.test(path) || cmakePath.test(path) || checksumManifest.test(path);
}

export const cam05Recipes = ["cam05-windows-x64", "cam05-android-arm64"] as const;
export type Cam05Recipe = typeof cam05Recipes[number];
export const isCam05Recipe = (recipe?: string): recipe is Cam05Recipe =>
  recipe === "cam05-windows-x64" || recipe === "cam05-android-arm64";
export const cam05Source = "vision-lab/ports/cam05-core";
export const cam05Reference = "vision-lab/reference/cam05/1.0.0";
export const cam05Entry = cam05Source + "/CMakeLists.txt";
export const cam05Sdk = {
  "cam05-windows-x64": "opencv-4.12.0-windows-x64",
  "cam05-android-arm64": "opencv-4.12.0-android-sdk-zip",
} as const;
export const cam05Output = {
  "cam05-windows-x64": "cam05-windows-x64-ctest.xml",
  "cam05-android-arm64": "libcam05_core.so",
} as const;
export const cam05ResultPath = "bridge-runtime/result";

export function cam05SourcePath(path: string) {
  return /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(path) &&
    (path.startsWith(cam05Source + "/") || path.startsWith(cam05Reference + "/")) &&
    (nativeProjectText(path) || /\/(?:tests?|testdata)\/.+\.(?:txt|csv|json)$/i.test(path));
}

export const nativeHash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

export function cam05SourceHash(pins: Record<string, string>, files: ReadonlyMap<string, Buffer>) {
  const paths = Object.keys(pins).sort();
  if (paths.length !== files.size || paths.some(path => {
    const data = files.get(path);
    return !data || nativeHash(data) !== pins[path];
  })) return null;
  return nativeHash(JSON.stringify(paths.map(path => [path, pins[path]])));
}

export function cam05DevelopmentHash(paths: readonly string[], files: ReadonlyMap<string, Buffer>) {
  if (!validCam05Scope(paths) || paths.length !== files.size || paths.some(path => !files.has(path))) return null;
  return nativeHash(JSON.stringify([...paths].sort().map(path => [path, nativeHash(files.get(path)!)])));
}

export type Cam05Development = { checkId: string; files: string[] };
const translationUnit = /\.(?:c|cpp|cc|cxx)$/i;

export function validCam05Scope(paths: readonly string[]) {
  return paths.length <= 128 && paths.some(path => path.startsWith(cam05Source + "/") && translationUnit.test(path)) &&
    new Set(paths.map(path => path.toLowerCase())).size === paths.length &&
    paths.every(path => cam05SourcePath(path) && nativeCodeSuffix.test(path) && path.length <= 240 &&
      !path.split("/").some(part => part.endsWith(".") || /^(?:build|dist|private|secrets?|credentials?|auth|node_modules|backups?|archives?|artifacts)(?:\.|$)/i.test(part)));
}

export function cam05Mode(pin: { head: string; requireReviewedHead?: boolean; development?: Cam05Development } | undefined,
  checkId: string, head: string | null, workspace: boolean, revision: number | null, direct: boolean,
  queuedMode?: "development" | "reviewed"): "development" | "reviewed" {
  if (!pin || direct || !head) throw new Error("CAM05_ISOLATION_REQUIRED: use an owner-registered isolated check with a current HEAD.");
  const development = pin.development?.checkId === checkId;
  if (queuedMode && (queuedMode === "development") !== development)
    throw new Error("CAM05_POLICY_CHANGED: native mode was revoked or changed.");
  if (development) {
    if (workspace && (!Number.isSafeInteger(revision) || revision === null || revision < 0))
      throw new Error("CAM05_REVISION_REQUIRED: supply the exact workspace revision.");
    return "development";
  }
  if (workspace) throw new Error("CAM05_SOURCE_UNREVIEWED: workspace builds require a separate owner-registered development check.");
  if (pin.requireReviewedHead && pin.head !== head)
    throw new Error("CAM05_SOURCE_UNREVIEWED: strict release policy requires the reviewed HEAD.");
  return "reviewed";
}

type NativeOverlay = { revision: number; base: Map<string, string | null>; data: Map<string, string | null> };

export function cam05Overlay(scope: readonly string[], revision: number | null, workspace: NativeOverlay,
  writable: (path: string) => boolean) {
  if (workspace.revision !== revision) throw new Error("CAM05_REVISION_CHANGED: refresh the workspace revision.");
  const overlay = new Map<string, { base: string | null; text: string }>();
  for (const [path, text] of workspace.data) {
    const base = workspace.base.get(path) ?? null;
    if (base === text && !scope.includes(path)) continue;
    if (!scope.includes(path) || text === null || (base !== text && !writable(path)))
      throw new Error("CAM05_SCOPE_DENIED: workspace edit is outside the registered writable source set: " + path);
    overlay.set(path, { base, text });
  }
  return overlay;
}

// Compile individual objects only. Never interpret project build files, link or run the output.
export function cam05ObjectCommands(kit: Cam05Kit, source: string, paths: readonly string[]) {
  if (!validCam05Scope(paths)) throw new Error("CAM05_SCOPE_DENIED: invalid development source manifest.");
  const includes = [join(source, cam05Source), join(source, cam05Source, "include"), join(source, cam05Reference, "contract")];
  const windows = "windowsSdkVersion" in kit;
  const compiler = windows ? join(kit.toolchain.root, "msvc/bin/Hostx64/x64/cl.exe")
    : join(kit.toolchain.root, "ndk/toolchains/llvm/prebuilt/windows-x86_64/bin/clang.exe");
  includes.push(join(kit.openCv.root, windows ? "opencv/build/include" : "sdk/native/jni/include"));
  return paths.filter(path => translationUnit.test(path)).sort().map((path, i) => {
    const input = join(source, path);
    const output = join(source, cam05ResultPath, String(i) + (windows ? ".obj" : ".o"));
    const c = /\.c$/i.test(path);
    return windows
      ? [compiler, "/nologo", "/c", ...(c ? ["/TC"] : ["/TP", "/std:c++17", "/EHsc"]),
        ...includes.map(dir => "/I" + dir), "/Fo" + output, input]
      : [compiler, "--target=aarch64-linux-android24", "-fPIC", "-c", "-x", ...(c ? ["c"] : ["c++", "-std=c++17"]),
        ...includes.map(dir => "-I" + dir), "-o", output, input];
  });
}

export type Cam05Tree = { root: string; sha256: string };
export type Cam05Kit = {
  toolchain: Cam05Tree; openCv: Cam05Tree; cmakeVersion: string;
} & ({ windowsSdkVersion: string } | { ndkVersion: string; exports: string[] });

export function overlapsNativeRoot(left: string, right: string) {
  const within = (parent: string, child: string) => {
    const path = relative(parent.toLowerCase(), child.toLowerCase());
    return !isAbsolute(path) && !path.split(/[\\/]/).includes("..");
  };
  return within(left, right) || within(right, left);
}

export function literalNativeRoot(path: string) {
  return isAbsolute(path) && resolve(path) !== parse(path).root &&
    !/[,:;"'&|<>^%!\r\n\[\]{}*?]/.test(path.replace(/^[a-z]:/i, "")) &&
    (process.platform !== "win32" || /^[a-z]:[\\/][^\\/]/i.test(path));
}

// Each verified tree is an owner-maintained, immutable input. Hash all readable bytes
// in the grant, including helper programs and CMake package files.
export async function inspectCam05Tree(root: string, signal?: AbortSignal, stopped = () => false) {
  const physical = (actual: string, expected: string) => process.platform === "win32"
    ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  const entries = new Map<string, string>();
  const directories: string[] = [];
  const paths = new Set<string>();
  let bytes = 0;
  async function visit(name: string) {
    signal?.throwIfAborted();
    if (stopped()) throw new Error("CAM-05 input verification stopped.");
    const path = join(root, name);
    const stat = await lstat(path);
    const key = name.toLowerCase();
    if (stat.isSymbolicLink() || !physical(await realpath(path), path) || paths.has(key) || paths.size >= 45_000) {
      throw new Error("Invalid CAM-05 tree path.");
    }
    paths.add(key);
    if (stat.isDirectory()) {
      if (name) directories.push(name);
      for (const child of await readdir(path)) await visit(name ? name + "/" + child : child);
      return;
    }
    if (!name || !stat.isFile() || stat.nlink !== 1 || stat.size > 1024 ** 3 || (bytes += stat.size) > 8 * 1024 ** 3) {
      throw new Error("CAM-05 input tree exceeds its limits.");
    }
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const unchanged = (value: typeof stat) => value.isFile() && value.nlink === 1 && value.dev === stat.dev &&
        value.ino === stat.ino && value.size === stat.size && value.mtimeMs === stat.mtimeMs && value.ctimeMs === stat.ctimeMs;
      if (!unchanged(await file.stat())) throw new Error("CAM-05 input changed during access.");
      const hash = createHash("sha256");
      if (stat.size) for await (const chunk of file.createReadStream({ autoClose: false, end: stat.size - 1, signal })) {
        if (stopped()) throw new Error("CAM-05 input verification stopped.");
        hash.update(chunk);
      }
      if (!unchanged(await lstat(path)) || !physical(await realpath(path), path)) throw new Error("CAM-05 input changed during access.");
      entries.set(name, hash.digest("hex"));
    } finally { await file.close(); }
  }
  if (!literalNativeRoot(root) || resolve(root) !== root || !(await lstat(root)).isDirectory()) throw new Error("Invalid CAM-05 tree root.");
  await visit("");
  const manifest = [...entries.keys(), ...directories].sort().map(path => [path, entries.get(path) ?? null]);
  return { entries, sha256: nativeHash(JSON.stringify(manifest)) };
}

export function planCam05(recipe: Cam05Recipe, kit: Cam05Kit, source: string, systemRoot: string,
  developmentFiles?: readonly string[]) {
  const tool = (...parts: string[]) => join(kit.toolchain.root, ...parts);
  const runtime = join(source, "bridge-runtime");
  const build = join(runtime, "build");
  const temp = join(runtime, "temp");
  const result = join(source, cam05ResultPath);
  const cmake = tool("cmake", "bin", "cmake.exe");
  const ctest = tool("cmake", "bin", "ctest.exe");
  const ninja = tool("ninja", "ninja.exe");
  const windows = recipe === "cam05-windows-x64" && "windowsSdkVersion" in kit ? kit.windowsSdkVersion : null;
  const android = recipe === "cam05-android-arm64" && "ndkVersion" in kit ? kit.ndkVersion : null;
  if (!windows && !android) throw new Error("CAM-05 recipe and toolchain do not match.");
  const ndk = tool("ndk");
  const toolchain = tool("ndk", "build", "cmake", "android.toolchain.cmake");
  const sdk = (...parts: string[]) => tool("winsdk", ...parts);
  const bin = tool("msvc", "bin", "Hostx64", "x64");
  const openCv = join(kit.openCv.root, windows ? "opencv/build" : "sdk/native/jni");
  const dlls = join(openCv, "x64/vc16/bin");
  const configure = [cmake, "-S", join(source, cam05Source), "-B", build, "-G", "Ninja",
    "-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_MAKE_PROGRAM=" + ninja, "-DOpenCV_DIR=" + openCv,
    "-DCMAKE_FIND_USE_PACKAGE_REGISTRY=OFF", "-DCMAKE_FIND_USE_SYSTEM_PACKAGE_REGISTRY=OFF",
    "-DFETCHCONTENT_FULLY_DISCONNECTED=ON",
    ...(windows ? [
      "-DCMAKE_C_COMPILER=" + join(bin, "cl.exe"), "-DCMAKE_CXX_COMPILER=" + join(bin, "cl.exe"),
      "-DCMAKE_LINKER=" + join(bin, "link.exe"), "-DCMAKE_RC_COMPILER=" + sdk("bin", windows, "x64", "rc.exe"),
      "-DCMAKE_MT=" + sdk("bin", windows, "x64", "mt.exe"), "-DBUILD_TESTING=ON",
    ] : [
      "-DCMAKE_TOOLCHAIN_FILE=" + toolchain, "-DANDROID_NDK=" + ndk, "-DANDROID_ABI=arm64-v8a",
      "-DANDROID_PLATFORM=android-24", "-DANDROID_STL=c++_static", "-DBUILD_SHARED_LIBS=ON",
      "-DOpenCV_STATIC=ON", "-DBUILD_TESTING=OFF", "-DCMAKE_LIBRARY_OUTPUT_DIRECTORY=" + result,
    ]),
  ];
  const versionCheck = join(runtime, "pinned-cmake.cmake");
  const commands = [[cmake, "-P", versionCheck]];
  if (developmentFiles) commands.push(...cam05ObjectCommands(kit, source, developmentFiles));
  else commands.push(configure, [cmake, "--build", build, "--parallel", "2", ...(android ? ["--target", "cam05_core"] : [])]);
  if (windows && !developmentFiles) commands.push([ctest, "--test-dir", build, "--build-config", "Release", "--parallel", "2",
    "--output-on-failure", "--no-tests=error", "--output-junit", join(result, cam05Output[recipe])]);
  return { commands, versionCheck, result, temp,
    env: { CI: "true", TEMP: temp, TMP: temp, HOME: temp, USERPROFILE: temp, XDG_CACHE_HOME: temp,
      PATH: [...(windows ? [bin, sdk("bin", windows, "x64"), dlls] : []), join(systemRoot, "System32")].join(";"),
      ...(windows && {
        INCLUDE: [tool("msvc", "include"), ...["ucrt", "shared", "um", "winrt", "cppwinrt"].map(name => sdk("Include", windows, name))].join(";"),
        LIB: [tool("msvc", "lib", "x64"), sdk("Lib", windows, "ucrt", "x64"), sdk("Lib", windows, "um", "x64")].join(";"),
      }),
    },
    requiredTools: ["cmake/bin/cmake.exe", "ninja/ninja.exe", ...(windows ? ["cmake/bin/ctest.exe",
      "msvc/bin/Hostx64/x64/cl.exe", "msvc/bin/Hostx64/x64/link.exe", "msvc/lib/x64/libcmt.lib",
      `winsdk/bin/${windows}/x64/rc.exe`, `winsdk/bin/${windows}/x64/mt.exe`, `winsdk/Lib/${windows}/ucrt/x64/ucrt.lib`,
      `winsdk/Lib/${windows}/um/x64/kernel32.lib`] : ["ndk/source.properties", "ndk/build/cmake/android.toolchain.cmake",
      "ndk/toolchains/llvm/prebuilt/windows-x86_64/bin/clang.exe"])],
    requiredSdk: windows ? ["opencv/build/OpenCVConfig.cmake", "opencv/build/x64/vc16/bin/opencv_world4120.dll"]
      : ["sdk/native/jni/OpenCVConfig.cmake", "sdk/native/staticlibs/arm64-v8a/libopencv_core.a"],
  };
}

export async function verifyCam05Kit(
  recipe: Cam05Recipe, kit: Cam05Kit, source: string, systemRoot: string, signal?: AbortSignal, stopped?: () => boolean,
) {
  const plan = planCam05(recipe, kit, source, systemRoot);
  for (const [tree, required] of [[kit.toolchain, plan.requiredTools], [kit.openCv, plan.requiredSdk]] as const) {
    const observed = await inspectCam05Tree(tree.root, signal, stopped);
    const paths = new Set([...observed.entries.keys()].map(path => path.toLowerCase()));
    if (observed.sha256 !== tree.sha256 || required.some(path => !paths.has(path.toLowerCase())))
      throw new Error("CAM-05 prepared input differs from its pin or fixed layout.");
    if (tree === kit.toolchain && "ndkVersion" in kit) {
      const property = join(tree.root, "ndk", "source.properties");
      const file = await open(property, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new Error("Invalid Android NDK version file.");
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const data = buffer.subarray(0, bytesRead);
        const versions = [...data.toString("utf8").matchAll(/^Pkg\.Revision[ \t]*=[ \t]*([^\s]+)[ \t]*\r?$/gm)];
        if (nativeHash(data) !== observed.entries.get("ndk/source.properties") || versions.length !== 1 || versions[0][1] !== kit.ndkVersion)
          throw new Error("Android NDK version differs from the CAM-05 pin.");
      } finally { await file.close(); }
    }
  }
}

// Standard ELF64 layout emitted by the pinned Android NDK. Read only the
// dynamic symbols and dependencies of the artifact that will be retained.
export function cam05AndroidAbi(data: Buffer, expected: readonly string[]) {
  if (data.length < 64 || data.subarray(0, 7).toString("hex") !== "7f454c46020101" ||
      data.readUInt16LE(16) !== 3 || data.readUInt16LE(18) !== 183 || data.readUInt32LE(20) !== 1 ||
      data.readUInt16LE(52) !== 64 || data.readUInt16LE(58) !== 64) return null;
  const sectionOffset = Number(data.readBigUInt64LE(40));
  const count = data.readUInt16LE(60);
  if (sectionOffset < 64 || count < 2 || count > 512 || sectionOffset + count * 64 > data.length) return null;
  const sections = Array.from({ length: count }, (_, index) => {
    const offset = sectionOffset + index * 64;
    return { type: data.readUInt32LE(offset + 4), start: Number(data.readBigUInt64LE(offset + 24)),
      size: Number(data.readBigUInt64LE(offset + 32)), link: data.readUInt32LE(offset + 40),
      stride: Number(data.readBigUInt64LE(offset + 56)) };
  });
  const tables = (type: number, stride: number) => {
    const matches = sections.filter(section => section.type === type);
    const table = matches[0], strings = table && sections[table.link];
    if (matches.length !== 1 || strings?.type !== 3 || table.stride !== stride ||
        !table.size || table.size % stride || table.size / stride > 10_000 ||
        [table, strings].some(section => section.start < 64 || section.start + section.size > data.length)) return null;
    const end = strings.start + strings.size;
    const name = (offset: number) => {
      if (offset >= strings.size) return null;
      const limit = Math.min(end, strings.start + offset + 256);
      const start = strings.start + offset;
      const zero = data.subarray(start, limit).indexOf(0);
      return zero <= 0 ? null : data.toString("latin1", start, start + zero);
    };
    return { table, name };
  };
  const symbols = tables(11, 24), dynamic = tables(6, 16);
  if (!symbols || !dynamic) return null;
  const programOffset = Number(data.readBigUInt64LE(32));
  const programCount = data.readUInt16LE(56);
  if (data.readUInt16LE(54) !== 56 || programOffset < 64 || programCount < 2 || programCount > 64 ||
      programOffset + programCount * 56 > data.length) return null;
  const segments = Array.from({ length: programCount }, (_, index) => programOffset + index * 56);
  const dynamicSegments = segments.filter(pos => data.readUInt32LE(pos) === 2);
  if (dynamicSegments.length !== 1 || !segments.some(pos => data.readUInt32LE(pos) === 1) ||
      segments.some(pos => data.readUInt32LE(pos) === 3) ||
      Number(data.readBigUInt64LE(dynamicSegments[0] + 8)) !== dynamic.table.start ||
      Number(data.readBigUInt64LE(dynamicSegments[0] + 32)) !== dynamic.table.size) return null;
  const exports: string[] = [];
  const needed: string[] = [];
  const sonames: string[] = [];
  for (let pos = symbols.table.start + 24; pos < symbols.table.start + symbols.table.size; pos += 24) {
    const binding = data[pos + 4] >> 4, visibility = data[pos + 5] & 3;
    if (binding === 0 || (visibility !== 0 && visibility !== 3)) continue;
    const name = symbols.name(data.readUInt32LE(pos));
    if (!name) return null;
    if (!data.readUInt16LE(pos + 6)) {
      if (/^(?:cam05|Java_|JNI_On)/i.test(name)) return null;
    } else {
      exports.push(name);
    }
  }
  let end = false;
  for (let pos = dynamic.table.start; pos < dynamic.table.start + dynamic.table.size; pos += 16) {
    const tag = data.readBigUInt64LE(pos);
    if (tag === 0n) { end = true; break; }
    if (tag === 15n || tag === 29n) return null;
    if (tag === 1n || tag === 14n) {
      const name = dynamic.name(Number(data.readBigUInt64LE(pos + 8)));
      if (!name || (tag === 1n && !/^lib(?:c|m|dl|log|z|android|jnigraphics)\.so$/.test(name))) return null;
      (tag === 1n ? needed : sonames).push(name);
    }
  }
  exports.sort();
  if (!end || sonames.length !== 1 || sonames[0] !== cam05Output["cam05-android-arm64"] ||
      expected.length !== 5 || JSON.stringify(exports) !== JSON.stringify([...expected].sort())) return null;
  return { format: "ELF64", machine: "AArch64", soname: sonames[0], exports, needed };
}
