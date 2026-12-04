import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
globalThis.fetch = async (target, options) => {
  const url = new URL(target);
  assert.equal(url.origin, "https://api.github.com");
  assert.equal(options.headers.authorization, "Bearer synthetic-gh-credential-fixture");
  const p = url.pathname;
  assert.ok(p.startsWith("/repos/example/fixture/"));
  const path = p.slice("/repos/example/fixture".length);
  const head = process.env.BRIDGE_RELEASE_FIXTURE_EXPECTED;
  const draft = { id: 431, draft: true, prerelease: false, target_commitish: head, tag_name: "v1.2.3",
    assets: [{ name: "android.apk", state: "uploaded", size: 10, digest: "sha256:" + "a".repeat(64) }] };
  if (path === "/releases") return Response.json([draft]);
  if (path === "/releases/431") return Response.json(draft);
  if (path === "/git/ref/heads/main") {
    return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: await readFile(process.env.BRIDGE_RELEASE_FIXTURE_SHA, "utf8") } });
  }
  if (path === "/actions/workflows/sign.yml") return Response.json({ id: 12, path: ".github/workflows/sign.yml", state: "active" });
  if (path === "/actions/workflows/publish.yml") return Response.json({ id: 13, path: ".github/workflows/publish.yml", state: "active" });
  if (path === "/actions/workflows/12/dispatches" || path === "/actions/workflows/13/dispatches") {
    assert.equal(options.method, "POST");
    await appendFile(process.env.BRIDGE_RELEASE_FIXTURE_LOG, options.body + "\n");
    return Response.json({ workflow_run_id: path.includes("/12/") ? 82 : 83 });
  }
  if (path === "/actions/runs/82" || path === "/actions/runs/83") {
    const id = Number(path.split("/").at(-1));
    return Response.json({ id, head_sha: head, head_branch: "main", workflow_id: id === 82 ? 12 : 13,
      event: "workflow_dispatch", status: "queued", conclusion: null });
  }
  throw new Error("Unregistered synthetic API endpoint.");
};
