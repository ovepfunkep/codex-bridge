import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { database } from "./engineering.js";
import { gitCommand, oidPattern, requireGitWrite } from "./git-workflow.js";
import { githubRepository } from "./github-actions.js";
import { releaseWorkflowSnapshot, releaseWorkflowReceiptMatches } from "./release-workflow-policy.js";
import { BridgeError, pickProject, redact, samePath, type Project } from "./projects.js";

const integer = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
export const releaseTag = z.string().regex(/^v[0-9]+\.[0-9]+\.[0-9]+$/).max(40);
const target = { expectedHead: z.string().regex(oidPattern) };
export const releaseRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("sign"), ...target, sign: z.literal(true) }),
  z.strictObject({ kind: z.literal("publish"), ...target, releaseId: integer,
    tag: releaseTag, assetSha256: checksum }),
]);
type Request = z.output<typeof releaseRequest>;
const draftAsset = z.object({ name: z.string(), state: z.string(), size: integer, digest: z.string().nullable().optional() });
const draftSchema = z.object({ id: integer, tag_name: releaseTag, target_commitish: z.string(),
  draft: z.boolean(), prerelease: z.boolean(), assets: z.array(draftAsset).max(32) });
const runSchema = z.object({ id: integer, head_sha: z.string(), head_branch: z.string(), workflow_id: integer,
  event: z.string(), status: z.string(), conclusion: z.string().nullable() });
const releaseToken = process.env.CODEX_BRIDGE_GITHUB_TOKEN;
delete process.env.CODEX_BRIDGE_GITHUB_TOKEN;
const policyLifetime = 15 * 60_000;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function checkedProject(project: Project) {
  const repository = githubRepository(project);
  if (!project.trustedDeveloper || !project.allowTasks || !project.workflow?.releaseWorkflows || !repository) {
    throw new BridgeError("GitHub release operations are outside the local project policy.");
  }
  const override = releaseToken;
  const remote = project.workflow.pushRemote!.httpsUrl;
  const response = override ?? (await gitCommand(project, ["-c", "credential.useHttpPath=false", "credential", "fill"],
    { input: "url=" + remote + "\n\n", network: true })).stdout
    .split(/\r?\n/).find(line => line.startsWith("password="))?.slice(9);
  if (!response || !/^[A-Za-z0-9_.-]{16,512}$/.test(response)) {
    throw new BridgeError("A local GitHub credential with Actions and release access is required.");
  }
  async function api(path: string, payload?: object) {
    let result: Response;
    try {
      result = await fetch("https://api.github.com/repos/" + repository + path, {
        method: payload ? "POST" : "GET",
        redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { authorization: "Bearer " + response, accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10", "content-type": "application/json", "user-agent": "Codex-Bridge" },
        ...(payload && { body: JSON.stringify(payload) }),
      });
    } catch { throw new BridgeError("GitHub request could not be confirmed."); }
    if (!result.ok) throw new BridgeError("GitHub rejected the request (HTTP " + result.status + ").");
    if (result.status === 204) return null;
    const reader = result.body?.getReader();
    if (!reader) throw new BridgeError("GitHub returned no response body.");
    let size = 0;
    const chunks: Buffer[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 1024 * 1024) { await reader.cancel(); throw new BridgeError("GitHub response exceeds the limit."); }
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } finally { reader.releaseLock(); }
  }
  return { repository, api, branch: project.workflow.branch, policies: project.workflow.releaseWorkflows };
}

function publicDraft(release: z.output<typeof draftSchema>) {
  return { releaseId: release.id, tag: release.tag_name, expectedHead: release.target_commitish,
    assets: release.assets.filter(asset => asset.state === "uploaded").map(asset => ({
      name: redact(asset.name).slice(0, 180), size: asset.size,
      sha256: /^sha256:[a-f0-9]{64}$/.test(asset.digest ?? "") ? asset.digest!.slice(7) : null,
    })) };
}

export async function readReleaseDraft(project: Project, head: string, tag: string, releaseId?: number, page = 1) {
  const { repository, api } = await checkedProject(project);
  const values = releaseId ? [await api("/releases/" + releaseId)] : z.array(z.unknown()).max(20).parse(await api("/releases?per_page=20&page=" + page));
  const matches = values.flatMap(value => {
    const d = draftSchema.safeParse(value);
    return d.success && d.data.draft && !d.data.prerelease && d.data.tag_name === tag && d.data.target_commitish === head ? [publicDraft(d.data)] : [];
  });
  if (matches.length > 1 || (releaseId && (matches.length !== 1 || matches[0].releaseId !== releaseId))) {
    throw new BridgeError("The exact draft release could not be verified against its tag and target SHA.");
  }
  return { repository, tag, expectedHead: head, release: matches[0] ?? null, nextPage: !releaseId && values.length === 20 && page < 50 ? page + 1 : null };
}

async function releasePlan(projectId: string, request: Request) {
  const project = await pickProject(projectId, [], true);
  const git = await requireGitWrite(project, request.expectedHead);
  const client = await checkedProject(project);
  const policy = client.policies[request.kind];
  if (!policy) throw new BridgeError("This release workflow is not registered.");
  const { branch, repository, api } = client;
  const path = ".github/workflows/" + policy.file;
  const blob = (await gitCommand(project, ["cat-file", "blob", request.expectedHead + ":" + path])).stdout;
  const { workflowSha256 } = releaseWorkflowSnapshot(policy, digest(blob));
  const workflow = z.object({ id: integer, path: z.string(), state: z.literal("active") }).parse(
    await api("/actions/workflows/" + encodeURIComponent(policy.file)));
  if (workflow.path !== path) throw new BridgeError("The remote workflow identity changed.");
  let draft;
  if (request.kind === "publish") {
    const d = (await readReleaseDraft(project, request.expectedHead, request.tag, request.releaseId)).release!;
    const matches = d.assets.filter(asset => asset.sha256 === request.assetSha256);
    if (d.assets.length !== 1 || matches.length !== 1) throw new BridgeError("Publication requires a single uploaded asset with the approved SHA-256.");
    draft = { id: d.releaseId, tag: d.tag, artifact: matches[0] };
  }
  const ref = z.object({ ref: z.string(), object: z.object({ type: z.literal("commit"), sha: z.string() }) }).parse(
    await api("/git/ref/heads/" + branch.split("/").map(encodeURIComponent).join("/")));
  if (git.branch !== branch || ref.ref !== "refs/heads/" + branch || ref.object.sha !== request.expectedHead) {
    throw new BridgeError("Local and GitHub branch tips must both match the approved SHA.");
  }
  return { project, api, plan: { projectId, root: project.root, repository, branch, request, workflow: workflow.id, path,
    workflowSha256, draft } };
}

function dispatchDatabase() {
  const db = database();
  db.exec("CREATE TABLE IF NOT EXISTS release_dispatches(id TEXT PRIMARY KEY,project TEXT NOT NULL,plan TEXT NOT NULL,checksum TEXT NOT NULL,state TEXT NOT NULL,expires INTEGER NOT NULL,run INTEGER)");
  return db;
}

export async function previewReleaseDispatch(projectId: string, request: Request) {
  const { plan } = await releasePlan(projectId, request);
  const encoded = JSON.stringify(plan);
  const dispatchId = randomUUID(), checksum = digest(encoded), expires = Date.now() + policyLifetime;
  const db = dispatchDatabase();
  db.prepare("DELETE FROM release_dispatches WHERE state='preview' AND expires<?").run(Date.now());
  db.prepare("INSERT INTO release_dispatches VALUES (?,?,?,?,'preview',?,NULL)").run(dispatchId, projectId, encoded, checksum, expires);
  const { root, ...visible } = plan;
  return { dispatchId, checksum, ...visible, expiresAt: new Date(expires).toISOString() };
}

export async function applyReleaseDispatch(id: string, checksum: string) {
  const db = dispatchDatabase();
  const row = db.prepare("SELECT * FROM release_dispatches WHERE id=?").get(id);
  if (!row || row.state !== "preview" || row.checksum !== checksum || digest(String(row.plan)) !== checksum || Number(row.expires) <= Date.now()) {
    throw new BridgeError("Dispatch preview changed, expired or was consumed.");
  }
  const request = releaseRequest.parse(JSON.parse(String(row.plan)).request);
  const { api, plan } = await releasePlan(String(row.project), request);
  if (digest(JSON.stringify(plan)) !== checksum) throw new BridgeError("Dispatch preview is stale.");
  if (db.prepare("UPDATE release_dispatches SET state='submitting' WHERE id=? AND state='preview' AND expires>?")
    .run(id, Date.now()).changes !== 1) throw new BridgeError("Dispatch preview was already consumed.");
  let runId: number | undefined;
  try {
    const inputs = request.kind === "sign" ? { sign: true } : { release_id: String(request.releaseId) };
    const accepted = await api("/actions/workflows/" + plan.workflow + "/dispatches", { ref: plan.branch, inputs });
    if (accepted === null) {
      db.prepare("UPDATE release_dispatches SET state='accepted_run_unidentified' WHERE id=?").run(id);
      return { dispatchId: id, status: "accepted_run_unidentified", expectedHead: request.expectedHead };
    }
    runId = z.object({ workflow_run_id: integer }).parse(accepted).workflow_run_id;
    db.prepare("UPDATE release_dispatches SET state='accepted_unverified',run=? WHERE id=?").run(runId, id);
    const run = await requireReleaseRun(plan, api, runId);
    db.prepare("UPDATE release_dispatches SET state='accepted' WHERE id=?").run(id);
    return { dispatchId: id, dispatchStatus: "accepted", ...run };
  } catch (error) {
    // POST may already have succeeded. Retain the receipt and never retry it.
    db.prepare("UPDATE release_dispatches SET state=? WHERE id=?").run(runId ? "accepted_unverified" : "delivery_unconfirmed", id);
    return { dispatchId: id, status: runId ? "accepted_unverified" : "delivery_unconfirmed", runId: runId ?? null,
      expectedHead: request.expectedHead, reason: error instanceof BridgeError ? error.message : "The dispatch response could not be verified." };
  }
}

async function requireReleaseRun(plan: Awaited<ReturnType<typeof releasePlan>>["plan"],
  api: Awaited<ReturnType<typeof checkedProject>>["api"], runId: number) {
  const run = runSchema.parse(await api("/actions/runs/" + runId));
  if (run.id !== runId || run.head_sha !== plan.request.expectedHead || run.head_branch !== plan.branch ||
      run.workflow_id !== plan.workflow || run.event !== "workflow_dispatch") {
    throw new BridgeError("GitHub run does not match the previewed workflow, branch and SHA.");
  }
  return { runId, expectedHead: run.head_sha, status: run.status, conclusion: run.conclusion,
    url: "https://github.com/" + plan.repository + "/actions/runs/" + run.id };
}

export async function releaseDispatchStatus(id: string, suppliedRunId?: number) {
  const db = dispatchDatabase();
  const row = db.prepare("SELECT * FROM release_dispatches WHERE id=?").get(id);
  if (!row || digest(String(row.plan)) !== row.checksum) throw new BridgeError("Unknown dispatch receipt.");
  const plan = JSON.parse(String(row.plan)) as Awaited<ReturnType<typeof releasePlan>>["plan"];
  const project = await pickProject(String(row.project), []);
  const client = await checkedProject(project);
  if (!samePath(project.root, plan.root) || client.repository !== plan.repository ||
      client.branch !== plan.branch || !releaseWorkflowReceiptMatches(client.policies[plan.request.kind], plan)) {
    throw new BridgeError("Dispatch access is outside the current local policy.");
  }
  const runId = typeof row.run === "number" ? row.run : suppliedRunId;
  if (row.run && suppliedRunId && row.run !== suppliedRunId) throw new BridgeError("Run ID differs from the dispatch receipt.");
  if (suppliedRunId && !["submitting", "delivery_unconfirmed", "accepted_run_unidentified", "accepted_unverified", "accepted"].includes(String(row.state))) {
    throw new BridgeError("No matching dispatch submission was recorded.");
  }
  const run = runId === undefined ? null : await requireReleaseRun(plan, client.api, runId);
  return { dispatchId: id, dispatchStatus: row.state, run, expectedHead: plan.request.expectedHead };
}
