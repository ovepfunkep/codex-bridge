# Codex Bridge

This repository contains the Windows implementation of Codex Bridge 1.7.0-rc.34.

ChatGPT sends an MCP request over Secure MCP Tunnel. The tunnel client forwards it to the Bridge process over stdio. Bridge applies local project policy, then handles the request directly or delegates it to an isolated check runner or an explicitly selected Codex profile.

## Where to start

- [MCP tools and schemas](src/index.ts)
- [Local project policy and path checks](src/projects.ts) and [content protection](src/secrets.ts)
- [Workspaces, patch previews and audit](src/engineering.ts)
- [Task lifecycle](src/tasks.ts), [Codex profiles](src/profiles.ts) and [App Server client](src/app-server.ts)
- [Check scheduling](src/checks.ts), [npm dependency fingerprint](src/npm-dependencies.ts) and [dependency cache](src/dependency-cache.ts)
- [Tunnel launcher](tunnel/Start-CodexBridgeTunnel.ps1) and [example local project policy](projects.example.json)

## Direct Mode and checkpoint recovery

- On Windows, project policy can opt into `executionMode: "direct"` for approved live roots under MXC. Set `directDevelopment` in the local project configuration and enable Trusted Developer and file creation and deletion for edit tasks. Use `readRoots`, `writeRoots`, `files`, `runtimeRoots`, `executableDirectories`, `readOnlyPaths`, and `excludedPaths` to define the scope. Direct checks support registered native typecheck and unit-test recipes. Network access is disabled.
- For a safe retry of a Direct Mode `start_task`, send a UUID as `idempotencyKey` and reuse it with the same arguments. A single Direct Mode writer can hold a project. `inspect_direct_development` checks selected paths and reports a request ID.
- A checkpoint preserves permitted text changes. For other files Bridge records available SHA-256 values and reports omissions. Automatic recovery requires a complete checkpoint. To recapture an incomplete checkpoint from a retained checkout, the owner can run `node plugins/codex-bridge/dist/index.mjs recover-task-checkpoint <task-id> <checkpoint-sha256>`. Register synthetic JSON under `fixtures` by exact path in the project's `files` list.
- `read_local_experiment_artifact` exposes owner-listed JSON and PNG files inside approved Direct Mode roots. Register their exact relative paths with `mcpArtifactFiles`. JSON is paginated and PNG is returned as native MCP image content.
- A missing, policy-allowed file returns `FILE_NOT_FOUND` from the source readers. Checkpoint diagnostics distinguish missing data, omissions and checksum mismatches.

## Local verification

With Node.js 24+ and pnpm, run the following from the repository root.

~~~text
pnpm install --frozen-lockfile
pnpm build
pnpm test
~~~

The offline tests use synthetic repositories and fixtures. Some integration tests require optional local fixtures or credentials. Connecting a tunnel requires the official tunnel client, an authorized OpenAI Platform tunnel and local credentials supplied on the machine that runs it. The snapshot contains an example configuration, with local state and credentials kept outside Git.
