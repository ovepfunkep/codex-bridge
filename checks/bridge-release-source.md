
# Bridge source and deployment

The development checkout registered as `codex-bridge` starts with the accepted source of the installed version. Keep local proposals and in-progress changes available separately when switching that baseline. For RC45.1, the release source receipt covers 108 files. The Output Scope document is a proposal and is outside that receipt.

For future releases, retain the exact approved source tree alongside the reviewed package. Record the source file digests, plugin version, bundle and adapter digests, and the digest of the rebuilt bundle with only its absolute build root replaced by `<source>`. Verify the development checkout and deployed package together before accepting the source baseline for a new version.

```powershell
node checks/verify-release-source.mjs checks/bridge-source-rc45.1.json '<installed plugin dist/index.mjs>'
```

The check reads the tree and deployed files and rebuilds in memory. An accepted rollout should also confirm the version reported by the running MCP and run a no-model preflight for `codex-bridge`. Use the same receipt when validating a rollback. A working tree with more changes fails the source comparison if it modifies an accepted file.

## RC46 Windows notification checkpoint

Before editing, 107 RC45.3 source entries matched `bridge-source-rc45.3.json` byte for byte. The supplied snapshot omitted `.gitignore`, the remaining entry. The installed bundle, adapter and normalized rebuild hashes require verification in the owner release environment.

RC46 reads the existing task completion feed and writes a separate local notification receipt database on first use. The task database and MCP contracts require no notification migration. Keep the receipt database when upgrading or rolling back to preserve deduplication. Windows sound configuration is optional and local to the Bridge state directory.

Local validation used Node 26.14.0. All 15 completion-store tests passed, including synthetic child timeout and abort. The core file list had 58 passes, two missing-esbuild failures and one optional Chromium skip. The full file list added two missing-MCP-SDK failures. TypeScript and bundling were blocked by missing offline dependencies. Node and PowerShell syntax checks passed, including the generated playback command. Registered owner runs and audible playback remain pending.

1. Run the existing registered `bridge-build`, `bridge-tests-core` and `bridge-tests` on the exact RC46 snapshot. Preserve the existing owner runner pins, record the source and artifact hashes, and prepare the RC46 release source receipt from the approved build.
2. In an owner maintenance window, verify the RC46 bundle and use the existing interactive launch path. Check that `get_bridge_info` reports `1.7.0-rc.46`, then run the no-model preflight for `codex-bridge`.
3. Use the fixed CLI sound test for all four cues on the owner's signed-in Windows PC. Confirm the selected Windows sound scheme makes them audible and distinguishable. Use the synthetic task fixture on the owner runner to confirm a cue follows durable completion through the managed tunnel or shortcut, stays silent during quiet hours, and emits once across a reconnect. Check that sound failure leaves the task result available.

Toast requires a supported desktop registration and delivery path and is deferred. This candidate also defers quota-reset notices. It uses the Codex usage/rate-limit result already recorded by the task, with no reset prediction or extra account requests.

## RC47 source candidate

RC47 starts from the supplied RC46 r2 source. The build, installer plan and local tests can run without a model turn. The Windows notification implementation and its persisted receipts are carried from RC46.

### Dependency provisioning

The local owner can pin either catalog entry in `sdk-registry.json` in the Bridge state directory. Use an independently verified lowercase SHA-256 of the exact official download. The check needs a recipe and the project needs its existing Trusted Developer and task permissions. Keeping this registry beside `projects.json` lets RC46 reuse its original configuration after rollback. An empty inventory means the selected check has no SDK registration. [Settings validation](../src/projects.ts#L219) · [Input registrations](../src/projects.ts#L265) · [Inventory and verification](../src/dependency-cache.ts#L79)

```json
{
  "packages": { "opencv-4.12.0-android-arm64": "<verified SHA-256>" },
  "projects": { "fableshot": { "android-debug": ["opencv-4.12.0-android-arm64"] } }
}
```

- `opencv-4.12.0-windows-x64` is the OpenCV project’s Windows distribution on GitHub Releases. The check receives the exact official self-extracting package as `BRIDGE_OPENCV_WINDOWS_X64_PACKAGE`. Provisioning downloads and verifies bytes without running or extracting the package. Building against it requires an owner-registered Windows native recipe and an approved extraction step. The current Windows Web and Bridge check recipes do not build a FableShot C++ target. [Fixed sources](../src/dependency-cache.ts#L21) · [Windows recipe list](../src/check-command.ts#L12)
- `opencv-4.12.0-android-arm64` is the official OpenCV Maven AAR, which includes multiple ABIs. The check receives it as `BRIDGE_OPENCV_ANDROID_AAR`. Project Gradle configuration must consume this local artifact and select `arm64-v8a` where required. The package cache does not supply the Android SDK, NDK, JDK, Gradle distributions or offline Maven dependencies. [Android inputs](../src/projects.ts#L156) · [Android executor](run-android-check.mjs#L25)

Run `node <trusted-bridge-bundle> provision-sdk <recipe-id>` from the local owner terminal to fill the dedicated `sdk-packages` cache. The cache is indexed by recipe and digest, and can be reused across registered project checks. The command accepts no URLs, credentials, binaries or destination paths. The GitHub redirect is limited to the OpenCV release asset endpoint and the final bytes must match the independent pin. A damaged entry must be removed locally before refilling it. Old pins can be pruned locally while checks are idle. [Owner CLI](../src/index.ts#L682) · [Broker and cache](../src/dependency-cache.ts#L124)

Use the read-only `get_sdk_inventory` tool with the project and optional check ID before an offline check. The runner rechecks the digest on use. Windows MXC receives one exact read-only file and Docker receives a read-only bind mount for that file. Direct execution and the narrow in-task typecheck mailbox do not receive the cache. [Registered execution](../src/checks.ts#L675) · [Windows file grants](../src/check-command.ts#L198) · [Docker mounts](../src/checks.ts#L721) · [Task check eligibility](../src/checks.ts#L1064)

### RC47.1 Windows fixture acceptance

The Windows MXC task probe found literal braces in the AppContainer TEMP ancestor of the form `Packages\sandbox.{GUID}`. The braces were present before and after physical path resolution. The probe reported only path length, delimiter kinds, absolute and namespace flags, and a boolean for the AppContainer directory shape. The SDK test had derived its synthetic state root from Node's `tmpdir()`, so the initial inventory could reject the path before checking whether the SDK package existed. The test now prefers the runner's existing `XDG_CACHE_HOME`, which is set inside the writable check snapshot for registered Bridge checks. It requires a physical scratch root with valid literal mount syntax, with TEMP as a fallback under the same checks. The production SDK cache continues to use the owner state root. [Registered scratch setup](../src/check-command.ts#L261)

Run the targeted test with `node --test test/dependency-cache.test.mjs` in the pinned dependency snapshot. For a Windows reproduction, use an existing writable test TEMP whose name contains braces and the existing physical `XDG_CACHE_HOME` whose path has no literal mount delimiters. Require the initial inventory to report `missing`, the verified entry to report `ready`, and the deliberately brace-bearing state path to report `SDK_CACHE_PATH_SYNTAX`. Confirm the official source URL and redirect assertions, rejected digest mismatch and corruption, one concurrent cache install, and rejected project/cache overlap. Then run the registered checks on this exact revision.

### Owner-local reuse of OpenCV 4.12.0 downloads

The Windows download `opencv-4.12.0-windows.exe` is the exact file accepted by the Windows recipe. Use the existing owner terminal, trusted Bridge bundle, project configuration and dedicated SDK registry. Get the independent digest for the exact asset from the `digest` field in GitHub's official release metadata when available. If absent, compare with a fresh download from the official release in an owner-controlled location and establish the pin there. A hash of the existing local file alone supplies no independent verification. [Official OpenCV release](https://github.com/opencv/opencv/releases/tag/4.12.0) · [Release metadata](https://api.github.com/repos/opencv/opencv/releases/tags/4.12.0)

For reuse without another download once the independent pin is available, populate the regular cache entry below while Bridge checks and provisioning are idle. Set `$bridgeBundle` to the absolute path of the trusted bundle and `$bridgeState` to its actual owner state root. Verify that `$bridgeState\sdk-packages` has no commas, line breaks, brackets, braces, asterisks or question marks and that neither it nor any configured project root contains the other. Use an owner-controlled physical directory chain on the local filesystem. The example uses the standalone registry and requires the official pin to be present in it before copying.

```powershell
$ErrorActionPreference = 'Stop'
$id = 'opencv-4.12.0-windows-x64'
$name = 'opencv-4.12.0-windows.exe'
$origin = Join-Path $env:USERPROFILE "Downloads\$name"
$registry = Get-Content -LiteralPath (Join-Path $bridgeState 'sdk-registry.json') -Raw | ConvertFrom-Json
$pin = $registry.packages.$id
if ($pin -cnotmatch '^[a-f0-9]{64}$') { throw 'Set the independently verified Windows package SHA-256 pin first' }
$file = Get-Item -LiteralPath $origin
if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $file.Length -le 0 -or $file.Length -gt 512MB -or
    (Get-FileHash -LiteralPath $origin -Algorithm SHA256).Hash -ine $pin) {
    throw 'The downloaded Windows package does not match the approved file and pin'
}

$parent = Join-Path $bridgeState "sdk-packages\$id"
foreach ($chain in @($parent, $file.DirectoryName)) {
    for ($dir = [IO.DirectoryInfo]::new($chain); $dir; $dir = $dir.Parent) {
        if ((Test-Path -LiteralPath $dir.FullName) -and
            ((Get-Item -LiteralPath $dir.FullName -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Use physical cache and download directories'
        }
    }
}
[IO.Directory]::CreateDirectory($parent) | Out-Null
$target = Join-Path $parent $pin
if (-not (Test-Path -LiteralPath $target)) {
    $stage = Join-Path $parent ('owner-pending-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage | Out-Null
    $stagedFile = Join-Path $stage $name
    try {
        [IO.File]::Copy($origin, $stagedFile, $false)
        if ((Get-FileHash -LiteralPath $stagedFile -Algorithm SHA256).Hash -ine $pin) {
            throw 'The staging copy differs from the verified pin'
        }
        [IO.Directory]::Move($stage, $target)
    } finally {
        if (Test-Path -LiteralPath $stagedFile) { Remove-Item -LiteralPath $stagedFile }
        if (Test-Path -LiteralPath $stage) { [IO.Directory]::Delete($stage) }
    }
}
$env:CODEX_BRIDGE_STATE = $bridgeState
$result = node $bridgeBundle provision-sdk $id
if ($LASTEXITCODE -ne 0) { throw 'Bridge rejected the cache entry' }
if (($result | ConvertFrom-Json).source -ne 'cache') { throw 'Bridge did not reuse the staged file' }
$result
```

Expect `source: "cache"`, then confirm `get_sdk_inventory` reports `ready` for the exact registered check. Bridge revalidates the file size, links, physical path and digest. An existing damaged entry needs owner cleanup while idle before retrying.

The extracted `opencv-4.12.0-android-sdk` directory comes from the GitHub Android SDK ZIP and supplies the native OpenCV SDK layout, including `sdk/native/jni/OpenCVConfig.cmake`. RC47's Android recipe instead pins the bytes of Maven Central's `org.opencv:opencv:4.12.0` AAR. A ZIP, extracted directory, or repacked subset cannot satisfy that pin. Keep the existing tree for owner-local use only after verifying the original ZIP independently and extracting it afresh, or verifying the tree against a fresh extraction of that verified ZIP. If the original ZIP is unavailable, obtain a verified original before relying on the tree. For the existing Bridge check, set the independent **AAR** pin and run `node $bridgeBundle provision-sdk opencv-4.12.0-android-arm64` from the owner terminal. Confirm `ready` and that the registered offline Gradle build consumes the exact AAR exposed by `BRIDGE_OPENCV_ANDROID_AAR` with `arm64-v8a` selected as needed. [Official AAR](https://repo.maven.apache.org/maven2/org/opencv/opencv/4.12.0/opencv-4.12.0.aar)

### Native CMake acceptance prerequisites

Run a Windows proof from an owner-reviewed source snapshot with a fixed CMake entry directory and target. Record the source manifest and hashes, the exact OpenCV package pin, and the versions and paths of owner-approved CMake, MSVC 2022 and the extractor. Use a fresh physical owner scratch directory. Recheck the cached package SHA-256 before extraction and extract it with the approved 7-Zip tool. Inspect the extracted tree for links and require the unique OpenCV package configuration at `opencv/build/OpenCVConfig.cmake`. Require the application's CMake entry point to use `find_package(OpenCV 4.12.0 EXACT CONFIG REQUIRED COMPONENTS core PATHS "${OpenCV_DIR}" NO_DEFAULT_PATH)`, with additional components only as needed by the reviewed target.

```powershell
# Set these absolute paths and the fixed target name from the owner-reviewed build record.
& $sevenZip x $verifiedPackage "-o$extractRoot" -y
if ($LASTEXITCODE -ne 0) { throw 'OpenCV extraction failed' }
$opencvConfig = Join-Path $extractRoot 'opencv\build'
if (-not (Test-Path -LiteralPath (Join-Path $opencvConfig 'OpenCVConfig.cmake') -PathType Leaf)) {
    throw 'OpenCV package configuration is missing'
}
& $cmake -S $nativeSource -B $nativeBuild -G 'Visual Studio 17 2022' -A x64 "-DOpenCV_DIR=$opencvConfig"
if ($LASTEXITCODE -ne 0) { throw 'Native configure failed' }
& $cmake --build $nativeBuild --config Release --target $nativeTarget
if ($LASTEXITCODE -ne 0) { throw 'Native build failed' }
```

Before registering a recipe, list each literal source input and exact expected Release artifact path, reject linked inputs and outputs, and run offline with only the approved SDK and toolchain available. Verify the configured OpenCV version, x64 target architecture, required runtime DLLs from the verified package, artifact SHA-256 and a smoke test of the reviewed target. Keep scratch outside source roots and collect only the declared outputs. Android native CMake acceptance would separately require a fixed verified SDK input, a pinned Android NDK and its CMake toolchain file, `ANDROID_ABI=arm64-v8a`, a fixed API level, and the exact declared Android outputs. Record those inputs before adding a native recipe to the registered runner.

### Owner-local maintenance

Use the owner’s isolated RC47 source snapshot and its pinned offline dependency set. Run the existing registered `bridge-build`, `bridge-tests-core` and `bridge-tests` checks. To prepare a bundle-only candidate, run `node checks/build-bridge.mjs --prepare-candidate <fresh-absolute-scratch-directory> <installed-base-bundle-sha256>` with `CODEX_BRIDGE_PINNED_JOB_ADDON` and `CODEX_BRIDGE_PINNED_JOB_ADDON_EXPECTED` set to the accepted adapter. The build writes the bundle and its receipt only to the new scratch directory. The receipt binds the candidate bytes, source digest, version, base bundle and existing native addon. Compare the candidate and source against the owner-verified build evidence before approving its receipt SHA-256. A digest identifies bytes and the build receipt alone supplies no acceptance evidence. [Candidate builder](build-bridge.mjs#L31) · [Registered recipe](../src/check-command.ts#L281)

An interactive owner launches the reviewed maintenance utility from the trusted tunnel installation. `PlanCandidate` verifies the receipt, current base, existing addon and candidate without writing. Explicitly approve that same receipt for `ActivateCandidate` with `-OwnerApproved`, after the existing tunnel and other sessions using that bundle have stopped and the active tasks and checks have drained. Both actions take `-CandidateDirectory` and `-ReceiptSha256`. The installation target is the bundle beside that trusted launcher. The transaction swaps one file atomically and leaves a digest-specific backup. `RollbackCandidate` uses that backup and the same receipt and refuses unexpected current bytes. It can recover a swap interrupted by a crash. [Owner maintenance gate](../tunnel/Manage-CodexBridgeTunnel.ps1#L223) · [Atomic replacement](../tunnel/Manage-CodexBridgeTunnel.ps1#L139)

The installed candidate must pass a bounded local version probe. A failure at that step rolls back as long as the bundle remains idle and the expected bytes match. With `-StartAfter` the utility also starts the existing managed tunnel and waits for a fresh readiness signal. A connector readiness timeout leaves the verified backup available and requires the stopped, idle rollback path. The utility refuses active or unreconciled work, preserves the configured state directory, and only replaces the exact bundle. Changes to the native addon, supervisor, installed plugin metadata, connector credentials or local policy need their existing owner workflows. [Local activity gate](../tunnel/Manage-CodexBridgeTunnel.ps1#L186) · [Restart and rollback](../tunnel/Manage-CodexBridgeTunnel.ps1#L255) · [Native deployment gates](windows/RC44-installation-gates.md)

### Workflow audit

**Routine engineering.** Project engineering already widens the ordinary source filename policy when the owner enables it for a Trusted Developer task project. RC47 lets an explicit selection of an existing ordinary directory supply the corresponding output grant when it passes the same protected-path checks. Whole-project inventory and directories that overlap protected paths do not imply a write root. Explicit `outputRoots` still cover new directories or narrower choices. `scope` with `engineering` now returns `conflicting_selection`. Use `engineering` with the current workspace revision and optional `files`. Legacy file allowlists, live Direct Mode roots and the registered build recipe’s source coverage still have their own scope semantics. [Engineering policy](../src/projects.ts#L433) · [Task preflight](../src/tasks.ts#L177) · [Write plan validation](../src/isolated-dependencies.ts#L42) · [Registered source types](../src/checks.ts#L57)

**Read-only, private and secret boundaries.** Read-only/reference, excluded, archive and workflow paths constrain sandbox grants and project transfer. Text entering a snapshot is checked for protected content. Explicit host-file approvals are project-bound, bounded, and integrity-checked. Private replay remains blocked pending an accepted private runner. [Protected paths](../src/projects.ts#L460) · [Path and snapshot checks](../src/tasks.ts#L121) · [Approved inputs](../src/task-inputs.ts#L25) · [Private replay gate](../src/checks.ts#L982)

**Execution and local policy boundaries.** Model workers and registered checks retain their fixed sandbox permissions and runner isolation. The existing npm lane has a dedicated lock-pinned preparation policy. Other toolchains, offline images, runner pins, build coverage and check timeouts still need an owner registration. The SDK broker supplies public inputs to that mechanism. Local policy updates, account/profile bindings and external Git/GitHub actions retain their owner or explicit confirmation checks. [Sandbox settings](../src/codex.ts#L138) · [Offline Docker invocation](../src/checks.ts#L727) · [npm cache implementation](../src/dependency-cache.ts#L271) · [Profile authorization](../src/profiles.ts#L71) · [Structural policy](../src/structural-operations.ts#L84) · [Push authorization](../src/repository-actions.ts#L283) · [Release pins](../src/github-release.ts#L102)

**Connector recovery.** Compare `get_bridge_info.toolSchemaSha256` after a reconnect and use `describe_bridge_tool` for current input fields and examples. A lost connector response has no authority to restart a Codex turn. Use a UUID for `start_task.idempotencyKey` in either mode and retain it with the original arguments. `get_task_by_request` queries the persisted task. An identical retry resolves to that task and a changed request is rejected. For an existing task or check ID, use its read-only wait or status call. A stopped local worker is reconciled as interrupted or unavailable, and a write without durable idempotency must be inspected before any new submission. The managed launcher’s bounded restart and activity probes distinguish connector loss, live local work and unverified activity. [Tool schema](../src/index.ts#L62) · [Task reconciliation](../src/tasks.ts#L305) · [Durable request key](../src/tasks.ts#L690) · [Check reconciliation](../src/checks.ts#L855) · [Bounded polling](../src/operation-wait.ts#L13) · [Tunnel probes](../tunnel/Start-CodexBridgeTunnel.ps1#L34)

**Capacity boundaries.** Snapshot, upload, response, log, artifact, CPU, memory, process and task concurrency limits remain. Account quotas and model access remain controlled by Codex. The configured host parallelism and timeouts apply only within the resources and service limits available to the owner. [Snapshot limits](../src/projects.ts#L67) · [Check limits](../src/checks.ts#L49) · [Task scheduling](../src/tasks.ts#L924) · [Quota preflight](../src/tasks.ts#L268)

### Supplied workspace validation

The dependency-independent test list passed 59 tests, including the candidate receipt writer and the RC46 completion tests. The full Node list reported 59 passes, one optional skip and four failures caused by unavailable dependencies. Two entries needed esbuild and two needed the MCP SDK. The task cache had neither package and the standard npm registry lookup failed in the sandbox. The TypeScript syntax and PowerShell parsing checks passed. The semantic TypeScript build and registered Windows and Docker checks still require the owner's pinned offline toolchain.

The supplemental scratch fixtures exercised the actual SDK cache code with synthetic HTTP and configuration, the Windows receipt and atomic replacement functions against disposable files, and the task request ledger against SQLite across independent Node processes. They covered integrity mismatch, unapproved and out-of-scope paths, stale receipts, active task/check refusal, rollback after an interrupted swap, and reconnect lookup with exact retry and changed retry. Live connector readiness, native addon compatibility, real OpenCV downloads, runner SDK mounts and a FableShot OpenCV build remain unverified.

## RC48 FableShot CAM-05

RC48 exposes MCP version `1.7.0-rc.48`. The two recipes use the existing Windows x64 App Server, MXC filesystem and network restrictions, tracked process teardown, check queue, bounded redacted logs and artifact receipts. Both take an exact reviewed FableShot Git HEAD and a separate per-recipe manifest of project-relative files and SHA-256 values. The checks run without a model turn.

- `cam05-windows-x64` configures Release with Ninja, MSVC 2022 x64 and OpenCV 4.12.0. It builds the reviewed CMake project's default targets and runs CTest for exactly two passing tests. The retained artifact is `cam05-windows-x64-ctest.xml` with its byte count, SHA-256, source fingerprint and Git HEAD.
- `cam05-android-arm64` uses the pinned Windows-host NDK r30 CMake toolchain, Ninja, API 24, `arm64-v8a`, static libc++ and static OpenCV 4.12.0. It builds the fixed `cam05_core` target. Bridge verifies `libcam05_core.so` directly for ELF64 AArch64, SONAME, the five owner-pinned dynamic exports and Android system-library dependencies. It refuses unresolved CAM-05 or JNI imports and dynamic OpenCV or libc++ linkage. If the library owns a JNI entry point, include that symbol in the exact export pin. JNI linkage in an Android app remains covered by the owner's app integration check.

### Prepare and pin the kits locally

1. Establish independent SHA-256 pins for the official OpenCV 4.12.0 Windows EXE and Android SDK ZIP. Stage them in the SDK cache as described above or provision them from an interactive owner terminal. The Windows package id is `opencv-4.12.0-windows-x64` and the Android native package id is `opencv-4.12.0-android-sdk-zip`. Keep the separate `opencv-4.12.0-android-arm64` Maven AAR pin and registration for `android-debug`. [Official OpenCV release](https://github.com/opencv/opencv/releases/tag/4.12.0)
2. Verify each archive against its independent pin immediately before extracting it into a fresh owner-controlled directory. Use an independently verified owner-approved 7-Zip executable with `x <verified-archive> -o<fresh-directory>`. Use 7-Zip to read the self-extracting EXE as an archive. The build receives the resulting OpenCV tree as a read-only input. The original archive is verified by the Bridge host before and after the check.
3. Use separate, dedicated physical toolchain and OpenCV roots for each recipe. The roots must be on a local drive outside all project roots and Bridge state, with no links, aliases, overlapping roots or shell/mount delimiters. Make the prepared trees immutable to the worker and any untrusted writer. Prepare and replace them while checks are idle. Include only public SDK/toolchain files in those trees. Use a short path for the disposable checkout and keep existing FableShot exclusions and Reference permissions.

The Windows toolchain tree contains `cmake/bin/cmake.exe` and `ctest.exe` with their matching CMake distribution, `ninja/ninja.exe`, and the contents of the reviewed MSVC 2022 toolset under `msvc/`. Include `msvc/bin/Hostx64/x64/`, `msvc/include/` and `msvc/lib/x64/`. Copy the matching Windows SDK's versioned `bin/`, `Include/` and `Lib/` trees under `winsdk/`. Keep its x64 `rc.exe`, `mt.exe`, UCRT and UM inputs. Retain the OpenCV extraction layout `opencv/build/OpenCVConfig.cmake` and `opencv/build/x64/vc16/bin/opencv_world4120.dll` with its matching headers, import libraries and runtime dependencies.

The Android toolchain tree contains the compatible Windows CMake distribution under `cmake/`, `ninja/ninja.exe` and the official Windows NDK r30 distribution under `ndk/`. Keep `ndk/source.properties`, `ndk/build/cmake/android.toolchain.cmake` and `ndk/toolchains/llvm/prebuilt/windows-x86_64/`. Set `ndkVersion` to the exact `Pkg.Revision`, and set `cmakeVersion` to the exact CMake release used to review the corresponding build, at least 3.24. If the ZIP contains an enclosing `OpenCV-android-sdk` directory, register that directory as the OpenCV root. It must contain `sdk/native/jni/OpenCVConfig.cmake` and the arm64 static libraries under `sdk/native/staticlibs/arm64-v8a/`.

From the reviewed RC48 Bridge source directory, compute each prepared tree pin with the same code used by the runner. Run once for each of the four physical roots by setting `$kitRoot` to the full root path. The runner verifies the complete layout and file bytes before starting CMake and again before retaining a successful result.

```powershell
node --input-type=module -e 'import { resolve } from "node:path"; import { inspectCam05Tree } from "./src/native-source.ts"; console.log((await inspectCam05Tree(resolve(process.argv[1]))).sha256)' $kitRoot
```

In the owner-only configuration, merge the following fields with the existing FableShot build runner and check catalogue. The owner uses existing Trusted Developer and task permissions. Keep the 600-second default or register a finite timeout up to 1800 seconds.

- Under `directEngineering.localChecks`, add `{"id":"cam05-windows-x64","recipe":"cam05-windows-x64","instructions":"Build reviewed CAM-05 with MSVC x64 and run CTest."}` and `{"id":"cam05-android-arm64","recipe":"cam05-android-arm64","instructions":"Build and verify the reviewed CAM-05 Android arm64 library."}`.
- Under `buildRunner.cam05`, add objects keyed by those same recipe names. Both objects have `head`, `sourceFiles` (literal slash-separated paths to lowercase SHA-256 values), `archiveSha256`, `cmakeVersion`, and `toolchain` and `openCv` objects with `root` and `sha256`. The Windows object also has `windowsSdkVersion` matching the versioned SDK directories. The Android object has `ndkVersion` and `exports`, an array of the five exact symbol names from the reviewed library contract. The two `archiveSha256` values must match the corresponding SDK registry entries.
- In the existing `sdk-registry.json`, merge the two native ids and their independent archive pins into `packages`. Under `projects.fableshot`, set `"cam05-windows-x64":["opencv-4.12.0-windows-x64"]` and `"cam05-android-arm64":["opencv-4.12.0-android-sdk-zip"]`. Keep the existing Android debug registration. With an inline registry, use the equivalent existing `buildRunner.sdkPackages` and per-project `buildRunner.sdkInputs` fields.

Review the transferred FableShot checkout for each build before generating its `sourceFiles`. Include `vision-lab/ports/cam05-core/CMakeLists.txt`, every C/C++ implementation and header, included CMake modules, Windows test sources and text test inputs used by CTest, and any JNI C/C++ files built into the Android target. Exact approved native text dependencies under `vision-lab/reference/cam05/1.0.0/` can be included as read-only source inputs. Capture takes only the pinned paths under those two roots. It supports the existing native suffixes and checksum manifest and allows `.txt`, `.csv` and `.json` under `test/`, `tests/` or `testdata/`. Use SHA-256 over file bytes, including line endings, from the actual checkout. Confirm that the reviewed CMake uses the given OpenCV 4.12.0 config, builds `cam05_core` with the fixed Android output location, and has two offline CTest cases on Windows. The transferred checkout and prepared kit layout require owner revalidation.

### Owner acceptance commands

Use the reviewed candidate with disposable owner test state and the accepted Windows Job adapter and App Server configuration. Keep existing live installation and registry files outside the acceptance run.

```powershell
node $bridgeBundle maintenance-probe
node $bridgeBundle provision-sdk opencv-4.12.0-windows-x64
node $bridgeBundle provision-sdk opencv-4.12.0-android-sdk-zip
git -C $reviewedFableShot rev-parse HEAD
```

Require version `1.7.0-rc.48`. In the owner's test MCP session issue these calls with the returned Git HEAD substituted for `<head>`.

```text
list_project_checks {"projectId":"fableshot"}
get_sdk_inventory {"projectId":"fableshot","checkId":"cam05-windows-x64"}
get_sdk_inventory {"projectId":"fableshot","checkId":"cam05-android-arm64"}
run_project_checks {"projectId":"fableshot","expectedHead":"<head>","checkId":"cam05-windows-x64","executionMode":"isolated"}
run_project_checks {"projectId":"fableshot","expectedHead":"<head>","checkId":"cam05-android-arm64","executionMode":"isolated"}
wait_for_check {"checkRunId":"<run id>","timeoutMs":15000}
get_check_results {"checkRunId":"<run id>"}
```

For both runs require available App Server registrations, ready exact SDK pins, completed status, `sourceChanged: false`, verified executor and scratch cleanup, and a single artifact with its expected name and SHA-256. On Windows require two passing tests. On Android compare the reported exports to the reviewed ABI. In the disposable acceptance setup exercise a changed input file, changed prepared SDK bytes, an AAR used in the ZIP slot and cancellation during execution using `cancel_check {"checkRunId":"<run id>"}`. Each must refuse successful artifact collection. If MXC cannot read the prepared kit or launch its x64 executables, record the failing path or helper, SDK digest, CMake and NDK/MSVC versions and cleanup result in the owner test evidence. Keep the dedicated read-only grants and offline execution requirements.

Run the existing registered `bridge-build`, `bridge-tests-core` and `bridge-tests` on RC48 with the accepted offline dependency and test-tool seed. The new fixtures are in `test/registered-check.test.mjs` and `test/dependency-cache.test.mjs`. RC47's candidate update and RC46's notification acceptance steps remain applicable.
