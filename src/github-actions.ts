import { z } from "zod";
import { BridgeError, redact, type Project } from "./projects.js";

const runSchema = z.object({
  id: z.number().int().positive(), name: z.string(), head_sha: z.string(), event: z.string(), status: z.string(),
  conclusion: z.string().nullable(), html_url: z.string(), created_at: z.string(),
});

export function githubRepository(project: Project) {
  const url = project.workflow?.pushRemote?.httpsUrl;
  const match = url && /^https:\/\/github\.com\/([A-Za-z0-9-]{1,40})\/([A-Za-z0-9_.-]{1,100})\.git$/.exec(url);
  return match && ![".", ".."].includes(match[2]) ? match[1] + "/" + match[2] : null;
}

export async function githubRuns(project: Project, head: string, page: number) {
  const repo = githubRepository(project);
  if (!repo) throw new BridgeError("The project has no pinned GitHub repository.");
  const url = new URL("https://api.github.com/repos/" + repo + "/actions/runs");
  url.search = new URLSearchParams({ head_sha: head, per_page: "20", page: String(page) }).toString();
  const result = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "Codex-Bridge" } })
    .catch(() => { throw new BridgeError("GitHub Actions could not be reached."); });
  if (!result.ok || !result.body) throw new BridgeError("GitHub Actions needs connected repository access or is rate-limited (HTTP " + result.status + ").");
  const reader = result.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > 1024 * 1024) { await reader.cancel(); throw new BridgeError("GitHub Actions response exceeds the limit."); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  const body = z.object({ total_count: z.number(), workflow_runs: z.array(runSchema).max(20) }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  return { repository: repo, head, page, nextPage: page * 20 < body.total_count ? page + 1 : null,
    runs: body.workflow_runs.filter((run) => run.head_sha === head).map((run) => ({
      id: run.id, name: redact(run.name).slice(0, 160), event: run.event, status: run.status, conclusion: run.conclusion,
      createdAt: run.created_at, url: "https://github.com/" + repo + "/actions/runs/" + run.id,
    })) };
}
