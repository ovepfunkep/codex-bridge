# Codex Bridge

This snapshot contains the Windows implementation of Codex Bridge 1.7.0-rc.22 for review.

ChatGPT sends an MCP request over Secure MCP Tunnel. The tunnel client forwards it to the Bridge process over stdio. Bridge applies local project policy, then handles the request directly or delegates it to an isolated check runner or an explicitly selected Codex profile.

## Where to start

- [MCP tools and schemas](src/index.ts)
- [Local project policy and path checks](src/projects.ts) and [content protection](src/secrets.ts)
- [Workspaces, patch previews and audit](src/engineering.ts)
- [Task lifecycle](src/tasks.ts), [Codex profiles](src/profiles.ts) and [App Server client](src/app-server.ts)
- [Check scheduling](src/checks.ts), [npm dependency fingerprint](src/npm-dependencies.ts) and [dependency cache](src/dependency-cache.ts)
- [Tunnel launcher](tunnel/Start-CodexBridgeTunnel.ps1) and [example local project policy](projects.example.json)

## Local verification

With Node.js 24+ and pnpm, run the following from the repository root.

~~~text
pnpm install --frozen-lockfile
pnpm build
pnpm test
~~~

The offline tests use synthetic repositories and fixtures. Some integration tests require optional local fixtures or credentials. Connecting a tunnel requires the official tunnel client, an authorized OpenAI Platform tunnel and local credentials supplied on the machine that runs it. The snapshot contains an example configuration, with local state and credentials kept outside Git.
