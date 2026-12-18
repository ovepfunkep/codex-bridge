import { windowsJobAddonDigest } from "./supervised-process.js";
import { inspectDirect, listLocalArtifacts, readLocalArtifact, releaseInterruptedProject } from "./direct-development.js";
import { maxWaitMs } from "./operation-wait.js";
import { browserSelection } from "./browser-check.js";
import { previewProjectArchive, projectArchiveStatus, restoreProjectArchive, saveProjectArchive } from "./project-archive.js";
import { applyStructure, previewStructure, recoverStructure, structureRequest, structureStatus } from "./structural-operations.js";
import { imageProbe } from "./image-probe.js";
import { applyGitAction, approveGitPush, gitActionStatus, previewGitAction, resolveGitAction } from "./repository-actions.js";
import { browserPreview } from "./browser-preview.js";
import { activeCheckCount, cancelCheck, checkArtifacts, checkLogs, checkProfileStatus, checkResult, checkStatus, previewArtifact, runCheckProfile, runRegisteredCheck, shutdownChecks, startCheckScheduler, waitForCheck, workspaceCheckEvidence } from "./checks.js";
import { buildArtifacts, MaintenanceError, maintenanceDigest, maintenanceRun, maintenanceStatus, maintenanceVersion, requestMaintenance } from "./artifacts.js";
import { githubRepository, githubRuns } from "./github-actions.js";
import { applyReleaseDispatch, previewReleaseDispatch, readReleaseDraft, releaseDispatchStatus, releaseRequest, releaseTag } from "./github-release.js";
import { commitDetails, fetchProjectRemote, gitLog, oidPattern, projectSyncStatus } from "./git-workflow.js";
import { applyWorkspaceToProject, createProjectCommit, pushProjectOperation, revertProjectOperation, applyPatch, approvePatch, closeWorkspace, createWorkspace, exportWorkspace, fileContent, fileInfo, fileRange, listWorkspaces,
  inspectProjectOperation, listProjectOperations, recoverProjectOperation, materializeWorkspace, preparePatch, prepareDirectProjectPatch, prepareTextEdits, prepareWorkspaceExport, projectChecks, searchCode, workspaceDiff, workspaceInfo, saveWorkspaceExport } from "./engineering.js";
import { compareUsage } from "./usage.js";
import { accountLimits, listModels } from "./models.js";
import { approveTaskInput, inputIds, preflightRequirements, privateReplayRole, removeTaskInput } from "./task-inputs.js";
import { provisionSdk, sdkInventory } from "./dependency-cache.js";
import { listProfiles, profileInfo, profilePolicy, profileStatus } from "./profiles.js";
import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer, type ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import manifest from "../plugins/codex-bridge/plugin.json" with { type: "json" };
import { isCodexAvailable } from "./codex.js";
import { BridgeError, BridgeDiagnosticError, ContentPolicyError, configuration, enforceBudget, freedomDefaults, projectBudgets, resourceCeilings, transportLimits, isArchivedPath, paths, pickProject, modelName, reasoningEffort, profileId, projectId, projects, projectEngineeringEnabled, projectFileLimit, readText, redact, relativePath, sdkRecipe, secretDiagnostics, stateRoot, taskId, taskTimeout, workspaceWriteEnabled } from "./projects.js";
import { approve, attachmentActivity, cancel, exportPatch, feedback, prepare, profileUsage, sessionUsage, shutdown, start, prepareCodexImport, activeTaskCount, hasActiveWorkspaceTask, usageSummary,
  preflightTask, readTaskFile, recoverTaskCheckpoint, recoverDirectTask, taskCheckpointOmissions, taskDiff, taskForStartRequest, taskResult, taskStatus, taskTimeouts, taskUsage, waitForTask, type StartRequestTrace } from "./tasks.js";
import { projectGit, projectGitDiff, projectTree, searchDocuments } from "./context.js";
import { activeSession, attachSession, detachSession, listSessions, runtimeInfo, sessionHistory, sessionInfo, listUsageSessions, ordinarySessionUsage } from "./sessions.js";

import { AccountIdentityError, inspectAccount } from "./account.js";
import { startWindowsTaskNotifications, testWindowsNotification } from "./completion-outbox.js";

delete process.env.CODEX_BRIDGE_TUNNEL_RUNTIME_KEY;

const readOnly = { readOnlyHint: true, openWorldHint: false };
const noArguments = z.strictObject({});
const contracts = new Map<string, { description: string; inputSchema: z.ZodType }>();
const server = new McpServer({ name: manifest.name, version: manifest.version }, {
  instructions: "Use direct MCP reads, search and Git for facts without launching Codex. For technical questions select exact files; use inline and low effort when suitable. Consider medium for ordinary development, high for complex debugging, and the highest supported effort for architecture or deep review. Check the selected profile catalogue before choosing. Use explicit attachment IDs for owner-approved session forks. Poll tasks by taskId. Use deterministic tools first. Edit isolated copies with prepare_patch then apply_patch. Preview any transfer to the original project first and use its exact revision, checksum and Git HEAD. Never publish without an explicit user instruction.",
});

contracts.set("ping", { description: "Verify that ChatGPT can call the local Codex Bridge. Returns a fresh probe ID.", inputSchema: noArguments });
server.registerTool("ping", {
  description: "Verify that ChatGPT can call the local Codex Bridge. Returns a fresh probe ID.",
  inputSchema: noArguments,
  annotations: readOnly,
}, () => ({
  content: [{ type: "text", text: `Связь с Codex Bridge установлена. ID проверки: ${randomUUID()}` }],
}));

contracts.set("probe_mcp_image", { description: "Return a synthetic PNG containing a fresh random visual marker. The response contains only the image.", inputSchema: noArguments });
server.registerTool("probe_mcp_image", {
  description: "Return a synthetic PNG containing a fresh random visual marker. The response contains only the image.",
  inputSchema: noArguments,
  annotations: readOnly,
}, imageProbe);

const bridgeInfoSchema = z.object({
  bridgeVersion: z.string(),
  codexCliAvailable: z.boolean(),
  toolSchemaSha256: z.string(),
});

function serializedContract(contract: { description: string; inputSchema: z.ZodType }) {
  return { description: contract.description, inputSchema: z.toJSONSchema(contract.inputSchema, { io: "input", unrepresentable: "any" }) };
}
const contractHash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
let registryHash: string | undefined;

contracts.set("get_bridge_info", { description: "Read the bridge version and whether the local Codex CLI responds to --version.", inputSchema: noArguments });
server.registerTool("get_bridge_info", {
  description: "Read the bridge version and whether the local Codex CLI responds to --version.",
  inputSchema: noArguments,
  outputSchema: bridgeInfoSchema,
  annotations: readOnly,
}, async () => {
  const info = {
    bridgeVersion: manifest.version,
    codexCliAvailable: await isCodexAvailable(),
    toolSchemaSha256: registryHash ??= contractHash([...contracts].map(([name, contract]) => [name, serializedContract(contract)])),
  };
  return {
    content: [{ type: "text", text: JSON.stringify(info) }],
    structuredContent: info,
  };
});

const projectInput = z.strictObject({ projectId });
const filesInput = projectInput.extend({ files: paths });
const lookupInput = z.strictObject({ taskId });
const taskPrompt = z.string().trim().min(1).max(8000);
const attachment = z.strictObject({ attachmentId: taskId });
const profileSelector = { profileId: profileId.optional() };
const sessionProject = projectInput.extend(profileSelector);
const sessionInput = sessionProject.extend({ sessionId: taskId });
const executionModeOption = z.enum(["direct", "isolated"]).optional();
const execution = { model: modelName.optional(), reasoningEffort: reasoningEffort.optional(), timeoutSeconds: taskTimeout.optional() };
const revision = z.number().int().min(0);
const target = z.strictObject({ workspaceId: taskId, baseRevision: revision });
const workspace = z.strictObject({ workspaceId: taskId });
const directRead = projectInput.extend({ workspaceId: taskId.optional() });
const engineering = target.optional();
const selectionFiles = z.array(relativePath).min(1);
const workspaceScope = z.union([z.literal("project"), z.array(relativePath).min(1)])
  .describe("Freedom Mode project selection. Use project for Git inventory or select existing directories and files. For a workspace revision, use engineering with optional files.")
  .optional();
const request = projectInput.extend({ executionMode: executionModeOption, files: selectionFiles.optional(), scope: workspaceScope, engineering,
  promptFile: relativePath.optional(), prompt: z.string().trim().min(1).max(128 * 1024).default("Follow the selected specification."), attachmentId: taskId.optional(), ...profileSelector, ...execution });
const preflightOptions = { inputIds: inputIds.optional(), requirements: preflightRequirements.optional() };
const outputRoots = z.array(relativePath).min(1).max(16)
  .describe("Isolated edit only. Literal project-relative directories within owner policy. May be new. For project engineering, existing ordinary directories selected in scope can also supply these grants.").optional();
const startRequest = request.partial().extend({ ...preflightOptions, outputRoots, taskId: taskId.optional(), idempotencyKey: taskId.optional(), prompt: z.string().trim().min(1).max(128 * 1024).optional() }).refine((input) =>
  input.taskId ? Object.keys(input).length === 1 : !!(input.projectId && (input.prompt || input.promptFile) &&
    (!input.outputRoots || (input.executionMode !== "direct" && !input.attachmentId))),
  "Supply taskId alone, or select the project and instructions.");
const taskAction = { readOnlyHint: false, destructiveHint: false, openWorldHint: true, idempotentHint: false };

function writeToolJournal(filename: string, entry: object) {
  const record=JSON.stringify({time:new Date().toISOString(),...entry}) + "\n";
  process.stderr.write(record);
  try {
    mkdirSync(stateRoot,{recursive:true});
    const path=join(stateRoot,filename);
    if ((statSync(path,{throwIfNoEntry:false})?.size ?? 0) < 1024 * 1024)
      appendFileSync(path,record,{mode:0o600});
  } catch { /* stderr still carries the diagnostic if local storage is unavailable. */ }
}

function tool<Input extends z.ZodType, Output extends object>(
  name: string, description: string, inputSchema: Input, annotations: typeof readOnly & { destructiveHint?: boolean; idempotentHint?: boolean },
  handle: (input: z.output<Input>, signal: AbortSignal, trace: StartRequestTrace) => Output,
  render?: (value: Awaited<Output>) => CallToolResult,
) {
  contracts.set(name, { description, inputSchema });
  const callback = async (input: z.output<Input>, extra: { signal: AbortSignal }) => {
    const requestId = randomUUID();
    const trace: StartRequestTrace = { stage: "tool_execution" };
    const inspect = name === "inspect_direct_development";
    const began = Date.now();
    if (inspect) writeToolJournal("tool-requests.ndjson",{event:"started",tool:name,requestId});
    try {
      const value = await handle(input, extra.signal, trace);
      if (inspect || name === "start_task") Object.assign(value,{requestId});
      if (inspect) writeToolJournal("tool-requests.ndjson",{event:"completed",tool:name,requestId,elapsedMs:Date.now()-began});
      return render ? render(value) : { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value as Record<string, unknown> };
    } catch (error) {
      const rawCode = error instanceof BridgeDiagnosticError ? error.systemCode : (error as NodeJS.ErrnoException | undefined)?.code;
      const systemCode = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(rawCode) ? rawCode : undefined;
      const failure = {requestId, tool:name, stage:error instanceof BridgeDiagnosticError ? error.stage : trace.stage,
        code:error instanceof BridgeDiagnosticError ? error.code : error instanceof AccountIdentityError ? "ACCOUNT_IDENTITY_UNAVAILABLE" :
          error instanceof ContentPolicyError ? error.diagnostic.code : error instanceof BridgeError ?
          trace.stage === "app_server_model_selection" ? "MODEL_SELECTION_REJECTED" : "BRIDGE_REQUEST_REJECTED" :
          systemCode?.includes("SQLITE") ? "BRIDGE_STATE_ERROR" : systemCode ? "BRIDGE_SYSTEM_ERROR" : "BRIDGE_INTERNAL_ERROR",
        systemCode, taskId:trace.taskId};
      writeToolJournal("tool-errors.ndjson",{...failure,elapsedMs:Date.now()-began});
      const message = error instanceof BridgeError ? redact(error.message) : "Bridge could not complete the request.";
      return {
        isError: true,
        content: [{ type: "text" as const, text: `${message} [${failure.code}, ${failure.stage}, requestId=${requestId}${trace.taskId ? ", taskId="+trace.taskId : ""}]` }],
        structuredContent: {...failure,
          ...(error instanceof ContentPolicyError ? { diagnostic: error.diagnostic } : {}),
          ...(error instanceof AccountIdentityError ? { accountIdentity: error.identity } : {})},
      };
    }
  };
  server.registerTool(name, { description, inputSchema, annotations }, callback as ToolCallback<Input>);
}

tool("list_projects", "List owner-enabled local projects. Select a projectId for all project operations.", noArguments, readOnly,
  async () => ({
    projects: (await projects()).map(({ id, label, allowTasks }) => ({ projectId: id, label, allowTasks })),
  }));
tool("get_project_context", "List files this project owner made available. Files and prompts are sent to Codex only when selected for a turn.",
  projectInput, readOnly, async ({ projectId }) => {
    const project = await pickProject(projectId, []);
    const active = (path: string) => !isArchivedPath(project, path);
    return { projectId, label: project.label, files: project.files.filter(active), readOnlyFiles: project.readOnlyFiles.filter(active),
      readOnlyRoots: project.readOnlyRoots.filter(active), isolatedOutputRoots: project.isolatedOutputRoots.filter(active),
      readRoots: project.readRoots.filter(active), allowTasks: project.allowTasks, projectEngineering: projectEngineeringEnabled(project),
      workflowBranch: project.workflow?.branch ?? null, pushConfigured: Boolean(project.workflow?.pushRemote) };
  });
tool("read_project_files", "Read selected project-relative UTF-8 files from the owner's allowlist.", filesInput, readOnly,
  async ({ projectId, files }) => {
    const project = await pickProject(projectId, []);
    const results = [], errors = [];
    let singleError: unknown;
    let remaining = 96 * 1024;
    for (const path of files) {
      try {
        await pickProject(projectId, [path]);
        const raw = await readText(project.root, path, projectFileLimit(project));
        const text = redact(raw, path, project.reviewedContent[path]);
        if (Buffer.byteLength(text) > remaining) {
          errors.push({ path, operation: "read", code: "response_limit", next: "Request a line range." });
          continue;
        }
        remaining -= Buffer.byteLength(text);
        const diagnostics = text === raw ? [] : secretDiagnostics(raw, path, project.reviewedContent[path]);
        results.push({ path, text, ...(diagnostics.length ? { diagnostics } : {}) });
      } catch (error) {
        singleError = error;
        errors.push({ path, operation: "read", code: error instanceof ContentPolicyError ? error.diagnostic.code : "file_unavailable",
          ...(error instanceof ContentPolicyError ? { diagnostic: error.diagnostic } : {}),
          reason: error instanceof BridgeError ? error.message : "File is absent or cannot be read.",
          next: "Check the path and project policy." });
      }
    }
    if (!results.length && files.length === 1) {
      if (singleError instanceof ContentPolicyError) throw singleError;
      throw new BridgeError(errors[0].reason ?? "File exceeds the response limit.");
    }
    return { projectId, files: results, errors };
  });
tool("search_project_code", "Search bounded approved source text without Codex. Optional regex supports literals, dots, anchors and simple character classes.",
  directRead.extend({ query: z.string().min(1).max(120), regex: z.boolean().default(false), caseSensitive: z.boolean().default(false),
    under: relativePath.optional(), extensions: z.array(z.string().regex(/^[a-z0-9]+$/).max(12)).max(12).optional(),
    limit: z.number().int().min(1).max(40).default(20), context: z.number().int().min(0).max(3).default(1),
    cursor: z.string().regex(/^[A-Za-z0-9_-]+$/).max(1024).optional().describe("Pass nextCursor from the preceding response with the same search.") }), readOnly, searchCode);
tool("read_file_range", "Read a bounded line range with revision and hash without Codex.",
  directRead.extend({ path: relativePath, revision: revision.optional(), startLine: z.number().int().positive().max(1_000_000), endLine: z.number().int().positive().max(1_000_000) }), readOnly,
  ({ projectId, path, startLine, endLine, workspaceId, revision }) => fileRange(projectId, path, startLine, endLine, workspaceId, revision));
tool("read_file_content", "Page through approved UTF-8 source even when an individual line exceeds the line-range response budget.",
  directRead.extend({ path: relativePath, revision: revision.optional(), offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(32000).default(32000), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }), readOnly,
  args => fileContent(args.projectId, args.path, args.offset, args.limit, args.expectedHash, args.workspaceId, args.revision));
tool("get_file_info", "Read file size, line count, hash and snapshot change metadata without file content.",
  directRead.extend({ path: relativePath }), readOnly, ({ projectId, path, workspaceId }) => fileInfo(projectId, path, workspaceId));
tool("create_workspace", "Create an isolated text revision from files, directories or an entire Git project in Freedom Mode.",
  projectInput.extend({ files: selectionFiles.optional(), scope: workspaceScope }).refine(input => !!(input.files || input.scope), "Select files or scope."),
  taskAction, ({ projectId, files, scope }) => createWorkspace(projectId, files ?? [], scope));
tool("list_workspaces", "List engineering workspaces and their lifecycle status. Use limit and offset to page.", projectInput.extend({
  limit: z.number().int().min(1).max(100).default(50), offset: z.number().int().min(0).max(1000).default(0),
}), readOnly, ({ projectId, limit, offset }) => listWorkspaces(projectId, limit, offset));
tool("get_workspace_info", "Read revision, hashes, pending patches, session handoffs and audit history.",
  workspace.extend({ offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(100) }),
  readOnly, ({ workspaceId, offset, limit }) => workspaceInfo(workspaceId, offset, limit));
tool("get_workspace_status", "Read status and current revision of a workspace.", workspace, readOnly, ({ workspaceId }) => workspaceInfo(workspaceId));
tool("get_workspace_diff", "Page through the cumulative diff using its exact checksum.",
  workspace.extend({offset:z.number().int().min(0).default(0),
    limit:z.number().int().min(1).max(transportLimits.diffPageCharacters).default(transportLimits.diffPageCharacters),
    expectedHash:z.string().regex(/^[a-f0-9]{64}$/).optional()}), readOnly,
  ({workspaceId, offset, limit, expectedHash}) => workspaceDiff(workspaceId, offset, limit, expectedHash));
tool("close_workspace", "Close a workspace at the stated revision and keep read-only history.",
  target, taskAction, ({ workspaceId, baseRevision }) => closeWorkspace(workspaceId, baseRevision));
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
tool("prepare_workspace_export", "Preview the diff or save it in the owner-configured directory using the preview revision and checksum.",
  workspace.extend({ save: z.strictObject({ revision, checksum }).optional() }), taskAction,
  ({ workspaceId, save }) => save ? saveWorkspaceExport(workspaceId, save.revision, save.checksum) : prepareWorkspaceExport(workspaceId, workspaceCheckEvidence));
const patchDescription = { description: taskPrompt, reason: z.string().trim().min(1).max(2000) };
const workspacePatchInput = target.extend({ ...patchDescription,
  changes: z.array(z.strictObject({ path: relativePath, content: z.string().max(transportLimits.patchFileCharacters).nullable() })).min(1).max(16) });
const directPatchInput = projectInput.extend({ ...patchDescription, expectedHead: z.string().regex(oidPattern),
  changes: z.array(z.strictObject({ path: relativePath, content: z.string().max(transportLimits.patchFileCharacters), expectedHash: checksum.nullable() })).min(1).max(16) });

// MCP SDK 1.32.2 publishes a root Zod union as an empty object in tools/list.
// Keep a strict, discoverable object at the root and enforce the original
// strict branch contracts without weakening the accepted argument set.
function validateTargetVariant(input: { workspaceId?: string; projectId?: string }, ctx: z.RefinementCtx,
  workspaceSchema: z.ZodType, projectSchema: z.ZodType) {
  if ((input.workspaceId !== undefined) === (input.projectId !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["workspaceId"], message: "Supply exactly one of workspaceId or projectId." });
    return;
  }
  const parsed = (input.workspaceId !== undefined ? workspaceSchema : projectSchema).safeParse(input);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  }
}

const patchInput = z.strictObject({
  workspaceId: taskId.optional().describe("Workspace variant only. Required together with baseRevision; omit projectId and expectedHead."),
  baseRevision: revision.optional().describe("Required with workspaceId. Exact snapshot revision."),
  projectId: projectId.optional().describe("Direct project variant only. Required together with expectedHead; omit workspaceId and baseRevision."),
  expectedHead: z.string().regex(oidPattern).optional().describe("Required with projectId. Exact Git HEAD."),
  ...patchDescription,
  changes: z.array(z.strictObject({
    path: relativePath.describe("Approved project-relative path."),
    content: z.string().max(transportLimits.patchFileCharacters).nullable().describe("New UTF-8 content. null is permitted only for workspace deletion."),
    expectedHash: checksum.nullable().optional().describe("Required for direct project changes (null for a new file); forbidden for workspace changes."),
  })).min(1).max(16),
}).superRefine((input, ctx) => validateTargetVariant(input, ctx, workspacePatchInput, directPatchInput));
tool("prepare_patch", "Prepare a hashed UTF-8 patch. Workspace variant: workspaceId, baseRevision, description, reason, changes[{path, content}] (null deletes). Direct project variant: projectId, expectedHead, description, reason, changes[{path, content, expectedHash}] (content must be a string; expectedHash is null only for new files). Do not mix variants. Existing policy and hash checks apply.",
  patchInput, taskAction, (input) => {
    enforceBudget(input.changes.reduce((bytes, file) => bytes + Buffer.byteLength(file.content ?? ""), 0),
      transportLimits.patchRequestBytes, "patch_request_bytes");
    if (input.workspaceId !== undefined) {
      const parsed = workspacePatchInput.parse(input);
      return preparePatch(parsed.workspaceId, parsed.baseRevision, parsed);
    }
    const parsed = directPatchInput.parse(input);
    return prepareDirectProjectPatch(parsed.projectId, parsed.expectedHead, parsed);
  });
tool("prepare_text_edits", "Prepare exact unique replacements against a workspace file checksum. Unchanged bytes retain their format.",
  target.extend({ description: taskPrompt, reason: z.string().trim().min(1).max(2000), edits: z.array(z.strictObject({ path: relativePath,
    expectedHash: checksum, replacements: z.array(z.strictObject({ find: z.string().min(1).max(16000), replace: z.string().max(16000) })).min(1).max(16) })).min(1).max(16) }),
  taskAction, ({ workspaceId, baseRevision, description, reason, edits }) => prepareTextEdits(workspaceId, baseRevision, description, reason, edits));
tool("apply_patch", "Apply an exact, policy-authorized patch to a snapshot atomically without calling Codex.",
  z.strictObject({ patchId: taskId, approvalHash: checksum }), taskAction,
  ({ patchId, approvalHash }) => applyPatch(patchId, approvalHash));
tool("prepare_codex_import", "Prepare a complete Codex checkpoint as a workspace patch. Interrupted tasks require the exact checkpointChecksum. Inspect omissions before importing. Apply with apply_patch.",
  lookupInput.extend({ checkpointChecksum: checksum.optional(), target: target.optional() }), taskAction,
  ({ taskId, checkpointChecksum, target }) => prepareCodexImport(taskId, checkpointChecksum, target));
tool("list_project_checks", "List named project checks that the owner can run locally.",
  projectInput, readOnly, ({ projectId }) => projectChecks(projectId));
const checkRequest = z.strictObject({
  executionMode: executionModeOption,
  checkId: projectId.describe("Recipe ID from list_project_checks."),
  workspaceId: taskId.optional().describe("Pair with revision for an isolated workspace."),
  revision: revision.optional().describe("Exact workspace revision. Get it from get_workspace_info."),
  projectId: projectId.optional().describe("Pair with expectedHead for the current authorized checkout."),
  expectedHead: z.string().regex(oidPattern).optional().describe("Full Git object ID from get_project_git_status."),
  selection: browserSelection.optional().describe("Optional Playwright file, literal title, failed run, repeat or worker count."),
}).superRefine((value, ctx) => {
  if (value.workspaceId) {
    if (value.projectId || value.expectedHead) ctx.addIssue({ code: "custom", path: ["workspaceId"], message: "Use workspaceId and revision without projectId or expectedHead." });
  } else {
    if (!value.projectId) ctx.addIssue({ code: "custom", path: ["projectId"], message: "Required unless workspaceId is supplied." });
    if (!value.expectedHead) ctx.addIssue({ code: "custom", path: ["expectedHead"], message: "Required with projectId." });
    if (value.revision !== undefined) ctx.addIssue({ code: "custom", path: ["revision"], message: "Only applies to a workspaceId." });
  }
});
tool("run_project_checks", "Queue a registered recipe. Use top-level {workspaceId, revision, checkId} or {projectId, expectedHead, checkId}. baseRevision is used for preparing patches.",
  checkRequest, taskAction, (input) => input.workspaceId
    ? runRegisteredCheck({ workspaceId: input.workspaceId, revision: input.revision, checkId: input.checkId, selection: input.selection, executionMode: input.executionMode })
    : runRegisteredCheck({ projectId: input.projectId!, expectedHead: input.expectedHead!, checkId: input.checkId, selection: input.selection, executionMode: input.executionMode }));
const workspaceCheckProfileInput = workspace.extend({ profileId: projectId, revision });
const projectCheckProfileInput = projectInput.extend({ profileId: projectId, expectedHead: z.string().regex(oidPattern) });
const checkProfileInput = z.strictObject({
  profileId: projectId.describe("Registered check profile ID."),
  workspaceId: taskId.optional().describe("Workspace variant only; requires revision."),
  revision: revision.optional().describe("Required with workspaceId; omit for project variant."),
  projectId: projectId.optional().describe("Project variant only; requires expectedHead."),
  expectedHead: z.string().regex(oidPattern).optional().describe("Required with projectId; omit for workspace variant."),
}).superRefine((input, ctx) => validateTargetVariant(input, ctx, workspaceCheckProfileInput, projectCheckProfileInput));
tool("run_check_profile", "Queue a registered check profile with {workspaceId, revision, profileId} OR {projectId, expectedHead, profileId}; do not mix variants. Every check uses pinned inputs and waits for its declared prerequisites.",
  checkProfileInput, taskAction,
  (input) => {
    const { profileId, ...target } = input.workspaceId !== undefined
      ? workspaceCheckProfileInput.parse(input) : projectCheckProfileInput.parse(input);
    return runCheckProfile(target, profileId);
  });
tool("get_check_profile_status", "Read aggregate status and the individual check runs of a registered profile invocation.",
  z.strictObject({ profileRunId: taskId }), readOnly, ({ profileRunId }) => checkProfileStatus(profileRunId));
tool("preview_project_archive", "Plan a local archive of approved tracked and untracked files. Set gitBranch to include a local archive branch.",
  projectInput.extend({ expectedHead: z.string().regex(oidPattern), paths, gitBranch: z.boolean().default(false) }), taskAction,
  ({ projectId, expectedHead, paths, gitBranch }) => previewProjectArchive(projectId, expectedHead, paths, gitBranch));
const archiveReceipt = z.strictObject({ archiveId: taskId, checksum, expectedHead: z.string().regex(oidPattern) });
tool("apply_project_archive", "Save an approved archive preview in the locally configured export directory and optionally create its local branch.",
  archiveReceipt, { ...taskAction, openWorldHint: false }, ({ archiveId, checksum, expectedHead }) => saveProjectArchive(archiveId, checksum, expectedHead));
tool("restore_project_archive", "Restore an approved archive to a verified export directory under the current project policy.",
  archiveReceipt.extend({ archiveSha256: checksum }), { ...taskAction, openWorldHint: false },
  ({ archiveId, archiveSha256, ...receipt }) => restoreProjectArchive(archiveId, archiveSha256, receipt));
tool("get_project_archive_status", "Verify the saved archive, its recoverable file count and its optional local Git ref.",
  z.strictObject({ archiveId: taskId }), readOnly, ({ archiveId }) => projectArchiveStatus(archiveId));
tool("preview_structural_operation", "Plan a fixed repository structure or policy operation. Execution uses existing Trusted Developer permissions. Project policy updates require the local owner.",
  projectInput.extend({ expectedHead: z.string().regex(oidPattern), operation: structureRequest }), taskAction,
  ({ projectId, expectedHead, operation }) => previewStructure(projectId, expectedHead, operation));
const structuralReceipt = z.strictObject({ operationId: taskId, checksum, expectedHead: z.string().regex(oidPattern) });
const structuralWrite = { ...taskAction, destructiveHint: true, openWorldHint: false };
tool("apply_structural_operation", "Apply an exact structural preview under the current owner-configured project permissions.",
  structuralReceipt, structuralWrite, ({ operationId, checksum, expectedHead }) => applyStructure(operationId, checksum, expectedHead));
tool("recover_structural_operation", "Recover an exact structural operation under the current project policy when HEAD, index and file hashes match.",
  structuralReceipt, structuralWrite, ({ operationId, checksum, expectedHead }) => recoverStructure(operationId, checksum, expectedHead));
tool("get_structural_operation", "Read the journal and current status of an owner-authorized structural operation.",
  z.strictObject({ operationId: taskId }), readOnly, ({ operationId }) => structureStatus(operationId));
tool("describe_bridge_tool", "Return the registered JSON Schema and examples for an MCP tool. Omit name to list all tool names.",
  z.strictObject({ name: z.string().regex(/^[a-z][a-z0-9_]*$/).max(80).optional() }), readOnly, ({ name }) => {
    if (!name) return { tools: [...contracts.keys()].sort() };
    const contract = contracts.get(name);
    if (!contract) throw new BridgeError("Unknown MCP tool name.");
    const id = "755db088-56de-4431-a552-bcd6e228bd50";
    const examples: Record<string, object[]> = {
      run_project_checks: [{ workspaceId: id, revision: 2, checkId: "typecheck" },
        { projectId: "fableshot", expectedHead: "a".repeat(40), checkId: "browser-tests" }],
      run_check_profile: [{ workspaceId: id, revision: 2, profileId: "quick" }, { projectId: "demo", expectedHead: "a".repeat(40), profileId: "quick" }],
      get_check_profile_status: [{ profileRunId: id }],
      preview_project_archive: [{ projectId: "demo", expectedHead: "a".repeat(40), paths: ["docs/old"], gitBranch: true }],
      get_project_archive_status: [{ archiveId: "00000000-0000-4000-8000-000000000001" }],
      preview_structural_operation: [{ projectId: "demo", expectedHead: "a".repeat(40),
        operation: { kind: "copy_binary", source: "assets/logo.png", destination: "assets/logo-copy.png" } }],
      get_structural_operation: [{ operationId: "00000000-0000-4000-8000-000000000002" }],
      apply_project_archive: [{ archiveId: "00000000-0000-4000-8000-000000000001", checksum: "b".repeat(64), expectedHead: "a".repeat(40) }],
      restore_project_archive: [{ archiveId: "00000000-0000-4000-8000-000000000001", checksum: "b".repeat(64),
        expectedHead: "a".repeat(40), archiveSha256: "c".repeat(64) }],
      apply_structural_operation: [{ operationId: "00000000-0000-4000-8000-000000000002", checksum: "b".repeat(64), expectedHead: "a".repeat(40) }],
      recover_structural_operation: [{ operationId: "00000000-0000-4000-8000-000000000002", checksum: "b".repeat(64), expectedHead: "a".repeat(40) }],
      prepare_patch: [{ workspaceId: id, baseRevision: 2, description: "Update documentation",
        reason: "Correct the example", changes: [{ path: "README.md", content: "# Project\n" }] },
        { projectId: "demo", expectedHead: "a".repeat(40), description: "Update documentation",
          reason: "Correct the example", changes: [{ path: "README.md", content: "# Project\n", expectedHash: "b".repeat(64) }] }],
      start_review: [{ projectId: "fableshot", reviewTarget: { type: "uncommitted" } }],
      wait_for_check: [{ checkRunId: id, timeoutMs: 15000 }],
      get_sdk_inventory: [{ projectId: "fableshot", checkId: "android-debug" }],
      preflight_task: [{ projectId: "demo", scope: ["src"], outputRoots: ["src"] },
        { projectId: "demo", engineering: { workspaceId: id, baseRevision: 2 } }],
      get_task_by_request: [{ idempotencyKey: id }],
    };
    const schema = serializedContract(contract);
    return { name, bridgeVersion: manifest.version, schemaSha256: contractHash(schema), ...schema, examples: examples[name] ?? [] };
  });
const waitTimeout = z.number().int().min(0).max(maxWaitMs).default(maxWaitMs);
const checkRunInput = z.strictObject({ checkRunId: taskId });
tool("wait_for_check", "Wait up to 15 seconds for an existing check, then return its result or current status. This never starts a check.",
  checkRunInput.extend({ timeoutMs: waitTimeout }), readOnly, ({ checkRunId, timeoutMs }, signal) => waitForCheck(checkRunId, timeoutMs, signal));
tool("get_check_status", "Read recorded state and timing for one build run.", checkRunInput, readOnly,
  ({ checkRunId }) => checkStatus(checkRunId));
tool("get_check_results", "Read exit status, source fingerprint, diagnostics and artifact receipts.", checkRunInput, readOnly,
  ({ checkRunId }) => checkResult(checkRunId));
tool("get_check_logs", "Read a page of bounded redacted stdout or stderr for a build run.",
  checkRunInput.extend({ stream: z.enum(["stdout", "stderr"]).default("stdout"), offset: z.number().int().min(0).max(262144).default(0),
    limit: z.number().int().min(1).max(8192).default(4096) }), readOnly,
  ({ checkRunId, stream, offset, limit }) => checkLogs(checkRunId, stream, offset, limit));
tool("cancel_check", "Cancel an active check and stop its isolated executor.", checkRunInput, taskAction,
  ({ checkRunId }) => cancelCheck(checkRunId));

tool("start_browser_preview", "Run a bounded Playwright interaction plan on an exact isolated workspace revision. Use the returned check run ID to poll results.", 
  workspace.extend({ checkId: projectId, revision, preview: browserPreview }), taskAction, runRegisteredCheck);
tool("get_preview_report", "Read a preview action result, accessibility tree, bounded DOM, or the list of completed actions and browser errors.",
  checkRunInput.extend({ actionIndex: z.number().int().min(0).max(23).optional() }), readOnly, async ({ checkRunId, actionIndex }) => {
    const raw = await previewArtifact(checkRunId, "preview-report.json");
    const result = z.object({
      results: z.array(z.object({ index: z.number(), kind: z.string(), artifact: z.string().optional(), dom: z.string().optional(),
        accessibility: z.string().optional(), viewport: z.object({ width: z.number(), height: z.number() }).optional() })).max(24),
      events: z.array(z.object({ kind: z.string(), message: z.string() })).max(30),
      failure: z.object({ index: z.number(), kind: z.string(), message: z.string() }).optional(),
    }).parse(JSON.parse(raw.toString("utf8")));
    const safe = (value: string | undefined) => value === undefined ? undefined : redact(value);
    const events = result.events.map(({ kind, message }) => ({ kind, message: redact(message) }));
    const failure = result.failure && { ...result.failure, message: redact(result.failure.message) };
    if (actionIndex === undefined) {
      return { checkRunId, actions: result.results.map(({ index, kind, artifact }) => ({ index, kind, artifact })), events, failure };
    }
    const action = result.results.find(({ index }) => index === actionIndex);
    if (!action) throw new BridgeError("This preview action is unavailable.");
    return { checkRunId, ...action, dom: safe(action.dom), accessibility: safe(action.accessibility) };
  });
const previewImageContract = { description: "Return a screenshot from an authorized Playwright preview as a native MCP PNG.",
  inputSchema: checkRunInput.extend({ name: z.string().regex(/^preview-[1-4]\.png$/) }) };
contracts.set("get_preview_image", previewImageContract);
server.registerTool("get_preview_image", {
  ...previewImageContract, annotations: readOnly,
}, async ({ checkRunId, name }) => {
  try {
    const png = await previewArtifact(checkRunId, name);
    if (png.length < 33 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || png.toString("ascii", 12, 16) !== "IHDR" ||
      png.readUInt32BE(16) < 1 || png.readUInt32BE(16) > 1440 || png.readUInt32BE(20) < 1 || png.readUInt32BE(20) > 1200) {
      throw new BridgeError("The preview image is not a supported PNG.");
    }
    return { content: [{ type: "image" as const, mimeType: "image/png", data: png.toString("base64") }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: error instanceof BridgeError ? error.message : "The preview image is unavailable." }] };
  }
});

tool("ask_codex", "Ask Codex a read-only question. Omit files for a Trusted Developer agent to explore an isolated repository. Inline requires selected files.",
  request.extend({ contextMode: z.enum(["agent", "inline"]).optional() }), taskAction,
  ({ projectId, files, prompt, attachmentId, profileId, contextMode, model, reasoningEffort, engineering, timeoutSeconds, scope, promptFile, executionMode }) =>
    prepare(projectId, files ?? [], prompt, "ask", attachmentId, profileId, { model, reasoningEffort }, contextMode,
      engineering && { id: engineering.workspaceId, revision: engineering.baseRevision }, undefined, timeoutSeconds, scope, promptFile, executionMode));
const commitSha = z.string().regex(oidPattern);
const reviewTarget = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("uncommitted") }),
  z.strictObject({ type: z.literal("operation"), operationId: taskId }),
  z.strictObject({ type: z.literal("commit"), commit: commitSha }),
  z.strictObject({ type: z.literal("range"), from: commitSha, to: commitSha }),
]);
tool("start_review", "Run native Codex Review in a read-only Trusted Developer snapshot. Repeat with only taskId if queued. Use wait_for_task for the result.",
  projectInput.extend({ reviewTarget, executionMode: executionModeOption, ...profileSelector, ...execution }).partial().extend({ taskId: taskId.optional() })
    .refine((value) => value.taskId ? Object.keys(value).length === 1 : !!(value.projectId && value.reviewTarget),
      "Supply taskId alone, or projectId and reviewTarget together."),
  taskAction, (input) => input.taskId ? start(input.taskId) :
    prepare(input.projectId!, [], "Review the supplied snapshot.", "review", undefined, input.profileId,
      { model: input.model, reasoningEffort: input.reasoningEffort }, "agent", undefined, input.reviewTarget!, input.timeoutSeconds, undefined, undefined, input.executionMode));
tool("get_sdk_inventory", "Verify pinned SDK inputs for isolated registered checks. Missing or damaged packages require local provisioning.",
  projectInput.extend({ checkId: projectId.optional() }), readOnly,
  async ({ projectId, checkId }, signal) => sdkInventory(await pickProject(projectId, []), checkId, signal));
tool("preflight_task", "Check the isolated snapshot, requested output roots and account without starting a model turn. Defaults to edit. Use kind ask for a read-only question.",
  projectInput.extend({ files: selectionFiles.optional(), scope: workspaceScope, engineering, outputRoots, kind: z.enum(["edit","ask"]).optional(), ...profileSelector,
    model: modelName.optional(), reasoningEffort: reasoningEffort.optional(), ...preflightOptions }), readOnly,
  ({projectId,files,scope,engineering,profileId,model,reasoningEffort,inputIds,requirements,outputRoots,kind}, signal) =>
    preflightTask(projectId,files ?? [],profileId,{model,reasoningEffort},inputIds ?? [],requirements ?? {files:[],tools:[]},
      engineering && {id:engineering.workspaceId,revision:engineering.baseRevision},scope,outputRoots,kind,true,signal));
tool("start_task", "Start a policy-authorized edit. Declare outputRoots for isolated additions. Use a UUID idempotencyKey and reuse the same arguments on retry. After reconnect, use get_task_by_request to look up that key. To start a queued request, pass only its taskId.",
  startRequest, taskAction, (input, signal, trace) => {
    if (input.taskId) return start(input.taskId,trace);
    trace.stage = "request_validation";
    const {idempotencyKey,inputIds,requirements,outputRoots,...payload}=input;
    if (idempotencyKey) {
      trace.key=idempotencyKey.toLowerCase();
      // Preserve hashes written by older Direct Mode clients.
      trace.payloadHash = input.executionMode === "direct" && !inputIds && !requirements
        ? contractHash(payload) : contractHash({ payload, inputIds, requirements, outputRoots });
    }
    const { projectId, files, prompt, attachmentId, profileId, model, reasoningEffort, engineering, timeoutSeconds, scope, promptFile, executionMode } = request.parse(payload);
    return prepare(projectId, files ?? [], prompt, "edit", attachmentId, profileId, { model, reasoningEffort }, "agent",
      engineering && { id: engineering.workspaceId, revision: engineering.baseRevision }, undefined, timeoutSeconds, scope, promptFile, executionMode,trace,
      inputIds, requirements, outputRoots, signal);
  });
tool("get_task_by_request", "Find the persisted task for a saved start_task idempotency key. This lookup never starts a model turn.",
  z.strictObject({ idempotencyKey: taskId }), readOnly, ({ idempotencyKey }) => taskForStartRequest(idempotencyKey));
tool("get_task_status", "Read the current state and latest observed Codex event.", lookupInput, readOnly,
  ({ taskId }) => taskStatus(taskId));
tool("wait_for_task", "Wait up to 15 seconds for an existing task, then return its result or current status. This never starts a model turn.",
  lookupInput.extend({ timeoutMs: waitTimeout }), readOnly, ({ taskId, timeoutMs }, signal) => waitForTask(taskId, timeoutMs, signal));
tool("get_task_result", "Read the actual Codex response and exit outcome for a task.", lookupInput, readOnly,
  ({ taskId }) => taskResult(taskId));
const taskPage = { offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(transportLimits.diffPageCharacters).default(transportLimits.diffPageCharacters), expectedHash: checksum.optional() };
tool("get_diff", "Page through a saved task diff. Set path for a file diff. Use nextOffset with patchSha256 as expectedHash.",
  lookupInput.extend({ ...taskPage, path: relativePath.optional() }), readOnly,
  ({ taskId, path, offset, limit, expectedHash }) => taskDiff(taskId, path, offset, limit, expectedHash));
tool("get_task_checkpoint_omissions", "List omitted paths and recovery diagnostics for a saved checkpoint.",
  lookupInput.extend({ offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(50) }), readOnly,
  ({taskId, offset, limit}) => taskCheckpointOmissions(taskId, offset, limit));
tool("read_task_file", "Read changed text or base64 resource pages from a saved task checkpoint. Use nextOffset and sha256 for additional pages.",
  lookupInput.extend({ ...taskPage, path: relativePath }), readOnly,
  ({ taskId, path, offset, limit, expectedHash }) => readTaskFile(taskId, path, offset, limit, expectedHash));
tool("send_feedback", "Continue a Codex session, or use new_session to restore an exact saved checkpoint into a new isolated checkout.",
  lookupInput.extend({ prompt: taskPrompt, executionMode: executionModeOption, ...execution, mode: z.enum(["session", "new_session"]).default("session"), checkpointChecksum: checksum.optional() }), taskAction,
  ({ taskId, prompt, model, reasoningEffort, timeoutSeconds, mode, checkpointChecksum, executionMode }) =>
    feedback(taskId, prompt, { model, reasoningEffort }, timeoutSeconds, mode, checkpointChecksum, executionMode));
tool("recover_direct_task", "Preview or restore a direct task against unchanged live hashes and Git state. Explicitly approve the preview before applying.",
  lookupInput.extend({ checkpointChecksum: checksum, previewOnly: z.boolean().default(true) }), { ...taskAction, destructiveHint: true },
  ({taskId,checkpointChecksum,previewOnly}) => recoverDirectTask(taskId,checkpointChecksum,previewOnly));
tool("cancel_task", "Cancel a queued task or request process-tree cancellation of a running task.",
  lookupInput, taskAction, ({ taskId }) => cancel(taskId));

tool("list_project_tree", "List approved files, directories and file kinds. Set under to inspect one folder within the policy.",
  projectInput.extend({ under: relativePath.optional(), limit: z.number().int().min(1).max(200).default(100) }),
  readOnly, ({ projectId, under, limit }) => projectTree(projectId, under, limit));
tool("search_project_docs", "Find matching text and paths in bounded, approved documentation. Select exact paths before reading or sending to Codex.",
  projectInput.extend({ query: z.string().trim().min(1).max(160), limit: z.number().int().min(1).max(20).default(10) }),
  readOnly, ({ projectId, query, limit }) => searchDocuments(projectId, query, limit));
const gitStatusInput = projectInput.extend({ limit: z.number().int().min(1).max(150).default(150),
  cursor: z.string().regex(/^[1-9][0-9]{0,8}:[a-f0-9]{64}$/).optional() });
tool("get_project_git_status", "Read paginated Git status for approved paths. Pass nextCursor unchanged to continue.",
  gitStatusInput, readOnly, ({ projectId, limit, cursor }) => projectGit(projectId, limit, cursor));
tool("list_project_changed_files", "List allowed Git status paths with staged and unstaged flags.", gitStatusInput, readOnly,
  ({ projectId, limit, cursor }) => projectGit(projectId, limit, cursor));
tool("get_project_staged_diff", "Read the staged diff of explicitly selected approved paths.", filesInput, readOnly,
  ({ projectId, files }) => projectGitDiff(projectId, files, true));
tool("get_project_git_diff", "Read the Git diff for explicitly selected and approved tracked text files.",
  filesInput.extend({ staged: z.boolean().default(false) }), readOnly,
  ({ projectId, files, staged }) => projectGitDiff(projectId, files, staged));
const head = z.string().regex(oidPattern);
const operationInput = z.strictObject({ operationId: taskId, expectedHead: head });
tool("apply_workspace_to_project", "Preview or transfer a complete workspace revision into an owner-authorized Git branch. Always preview before writing.",
  target.extend({ checksum, expectedHead: head, description: taskPrompt, previewOnly: z.boolean().default(true) }), taskAction,
  ({ workspaceId, baseRevision, checksum, expectedHead, description, previewOnly }) =>
    applyWorkspaceToProject(workspaceId, baseRevision, checksum, expectedHead, description, previewOnly, () => hasActiveWorkspaceTask(workspaceId)));
tool("list_project_operations", "List journaled project operations.",
  projectInput.extend({ limit: z.number().int().min(1).max(40).default(15), offset: z.number().int().min(0).max(10000).default(0) }), readOnly,
  ({ projectId, limit, offset }) => listProjectOperations(projectId, limit, offset));
tool("get_project_operation", "Read journal and live file classification for a project operation.", z.strictObject({ operationId: taskId }), readOnly,
  ({ operationId }) => inspectProjectOperation(operationId));
tool("inspect_project_operation", "Preview recovery actions and obtain their fresh checksum.", z.strictObject({ operationId: taskId }), readOnly,
  ({ operationId }) => inspectProjectOperation(operationId));
tool("recover_project_operation", "Preview or perform journaled recovery without overwriting unrelated edits.",
  operationInput.extend({ checksum, action: z.enum(["confirm", "continue", "rollback"]), previewOnly: z.boolean().default(true) }), taskAction,
  ({ operationId, expectedHead, checksum, action, previewOnly }) => recoverProjectOperation(operationId, expectedHead, checksum, action, previewOnly));
tool("get_bridge_limits", "Inspect the effective limits, policy origin and resource ceilings for an enabled project.", projectInput, readOnly,
  async ({ projectId }) => {
    const project = await pickProject(projectId, []);
    const config = await configuration();
    const budget = projectBudgets(project);
    return { projectId, freedomMode: !!project.freedomMode, resourceCeilings, limits: [
      { name: "textFileBytes", value: projectFileLimit(project), source: "project_policy", configurable: true, freedomDefault: freedomDefaults.fileBytes, reason: "UTF-8 validation and secret scan budget" },
      { name: "textSnapshotBytes", value: budget.snapshotBytes, source: "project_policy", configurable: true, freedomDefault: freedomDefaults.snapshotBytes, reason: "SQLite and process memory budget" },
      { name: "taskSlots", value: project.freedomMode ? config.taskParallelism : 2, source: "local_policy", configurable: true, freedomDefault: 2, reason: "Host capacity. Null uses available memory without a fixed slot count." },
      { name: "taskTimeoutSeconds", value: await taskTimeouts(), source: "local_policy", configurable: true, freedomDefault: 3600, reason: "Model runtime deadline. Null disables the deadline." },
      { name: "storedTasks", value: project.freedomMode ? null : 200, source: "project_policy", configurable: true, freedomDefault: null, reason: "Local history storage" },
      { name: "storedWorkspaces", value: project.freedomMode ? null : 128, source: "project_policy", configurable: true, freedomDefault: null, reason: "Local history storage" },
      { name: "patchHistory", value: project.freedomMode ? null : 80, source: "project_policy", configurable: true, freedomDefault: null, reason: "Local history storage" },
      { name: "inlineModelContextBytes", value: 48 * 1024, source: "bridge", configurable: false, freedomDefault: 48 * 1024, reason: "Use an agent snapshot for larger source context" },
      ...([
        ["binaryFileBytes", budget.binaryFileBytes, "fileBytes"],
        ["buildInputBytes", budget.buildBytes, "snapshotBytes"], ["buildInputFiles", budget.buildFiles, "buildFiles"],
        ["reviewBytes", budget.reviewBytes, "snapshotBytes"], ["reviewPaths", budget.reviewPaths, null],
        ["gitMetadataBytes", budget.gitMetadataBytes, null], ["gitOutgoingCommits", budget.outgoingCommits, "outgoingCommits"],
        ["gitOutgoingChanges", budget.outgoingChanges, "outgoingChanges"],
      ] as const).map(([name, value, policyKey]) => ({name, value, configurable: !!policyKey,
        source: policyKey ? "project_policy" : "bridge", ...(policyKey && {policyKey: "freedomMode." + policyKey})})),
      { name: "patchRequestBytes", value: transportLimits.patchRequestBytes, source: "mcp_transport", configurable: false },
      { name: "patchFileCharacters", value: transportLimits.patchFileCharacters, source: "mcp_transport", configurable: false },
      { name: "checkParallelism", value: { docker: config.buildRunner?.dockerParallelism ?? 1, appServer: config.buildRunner?.appServerParallelism ?? 1 }, source: "local_policy", configurable: true, freedomDefault: 1, reason: "Backend isolation and host resources" },
      { name: "waitForOperationMs", value: maxWaitMs, source: "mcp_transport", configurable: false, freedomDefault: maxWaitMs, reason: "Bounded tunnel request" },
      { name: "diffPageCharacters", value: transportLimits.diffPageCharacters, source: "mcp_transport", configurable: false, freedomDefault: transportLimits.diffPageCharacters, reason: "Bounded response with a checksum and continuation offset" },
      { name: "checkTimeoutSeconds", value: project.directEngineering?.localChecks.map(check => ({ checkId: check.id, seconds: check.timeoutSeconds })) ?? [], source: "recipe_policy", configurable: true, freedomDefault: 600, reason: "Recipe deadline. Null disables the deadline." },
    ] };
  });
tool("inspect_direct_development", "Inspect the owner-approved live read scope without launching a model.",
  projectInput.extend({ files: paths.optional() }), readOnly, async ({projectId, files}, _signal, trace) => {
    trace.stage="project_policy";
    const project=await pickProject(projectId, []);
    trace.stage="direct_inspection";
    return inspectDirect(project, files ?? []);
  });
tool("list_local_experiment_artifacts", "List owner-approved experimental artifact roots or page through a directory. Pass a directory path from the previous result to descend.",
  projectInput.extend({path:relativePath.optional(),after:z.string().max(240).optional(),
    limit:z.number().int().min(1).max(100).default(50)}), readOnly,
  async ({projectId,path,after,limit})=>listLocalArtifacts(await pickProject(projectId,[]),path,after,limit));
tool("read_local_experiment_artifact", "Read a page of an owner-approved local text report or return a PNG or JPEG as a native MCP image.",
  projectInput.extend({path:relativePath,offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(16000).default(12000),
    expectedSha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}), readOnly,
  async ({projectId,path,offset,limit,expectedSha256},_signal,trace)=>{
    trace.stage="artifact_read";
    return readLocalArtifact(await pickProject(projectId,[]),path,offset,limit,expectedSha256);
  }, ({metadata,image})=>({
    structuredContent:metadata,
    content:image ? [{type:"image",mimeType:metadata.mimeType as "image/png" | "image/jpeg",data:image}] : [{type:"text",text:JSON.stringify(metadata)}],
  }));
tool("get_project_capabilities", "Read enabled project scopes, Git configuration, check registry and pending recovery.", projectInput, readOnly,
  async ({ projectId }) => {
    const project = await pickProject(projectId, []);
    const operations = (await listProjectOperations(projectId, 40, 0)).operations.filter((item) => ["applying", "reverting", "recovery_required", "commit_index_recovery"].includes(String(item.state)));
    const active = (path: string) => !isArchivedPath(project, path);
    return { bridgeVersion: manifest.version, projectId, readRoots: project.readRoots.filter(active), readOnlyFiles: project.readOnlyFiles.filter(active),
      freedomMode: project.freedomMode ?? null, workspaceWrite: workspaceWriteEnabled(project), trustedDeveloper: project.trustedDeveloper, workflowBranch: project.workflow?.branch ?? null,
      commitConfigured: !!project.workflow, pushConfigured: !!project.workflow?.pushRemote,
      pushRequiresExplicitInstruction: true, ci: githubRepository(project) ? "github_read_by_sha_and_external_connector" : "not_configured", codexCliAvailable: await isCodexAvailable(),
      taskTimeoutSeconds: await taskTimeouts(), waitMaxMs: 15000,
      checks: await projectChecks(projectId), pendingOperations: operations };
  });
tool("revert_project_operation", "Restore only the recorded paths of a Bridge operation, preserving later external edits and Git history.",
  operationInput, taskAction, ({ operationId, expectedHead }) => revertProjectOperation(operationId, expectedHead));
tool("create_project_commit", "Commit only the cleanly separated paths in one applied Bridge operation. Keep unrelated staged changes.",
  operationInput.extend({ message: taskPrompt.max(500) }), taskAction,
  ({ operationId, expectedHead, message }) => createProjectCommit(operationId, expectedHead, message));
tool("push_project_changes", "Publish only the recorded current Bridge commit to the pinned HTTPS remote. Call only after explicit user authorization to push.",
  operationInput.extend({ confirmPush: z.literal(true) }), taskAction,
  ({ operationId, expectedHead }) => pushProjectOperation(operationId, expectedHead));
tool("get_project_sync_status", "Compare local HEAD and tracking ref. Optionally observe the pinned remote without changing refs.",
  projectInput.extend({ live: z.boolean().default(false) }), readOnly,
  async ({ projectId, live }) => projectSyncStatus(await pickProject(projectId, []), live));
tool("fetch_project_remote", "Fetch only the configured branch into its pinned local tracking ref.",
  projectInput.extend({ expectedHead: head }), taskAction,
  async ({ projectId, expectedHead }) => fetchProjectRemote(await pickProject(projectId, [], true), expectedHead));
const gitActionInput = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pull"), expectedHead: head, expectedTrackingHead: head }),
  z.strictObject({ kind: z.literal("commit"), expectedHead: head, paths: z.array(relativePath).min(1).max(transportLimits.gitSelectionPaths), message: taskPrompt.max(500),
    operationIds: z.array(taskId).max(40).optional() }),
  z.strictObject({ kind: z.literal("push"), expectedHead: head }),
]);
tool("preview_git_action", "Preview a fast-forward from the fetched branch, a commit of an exact selected change set, or a push of the present HEAD. Returns an expiring action ID and checksum.",
  projectInput.extend({ action: gitActionInput }), taskAction, ({ projectId, action }) => previewGitAction(projectId, action));
tool("apply_git_action", "Perform an exact unexpired Git preview. Push through Trusted Developer requires confirmPush=true after an explicit user instruction.",
  z.strictObject({ actionId: taskId, checksum, confirmPush: z.literal(true).optional() }), { ...taskAction, destructiveHint: true },
  ({ actionId, checksum, confirmPush }) => applyGitAction(actionId, checksum, confirmPush));
tool("get_git_action", "Read the state and recorded result of a Git action.",
  z.strictObject({ actionId: taskId, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(150).default(150) }),
  readOnly, ({ actionId, offset, limit }) => gitActionStatus(actionId, offset, limit));
tool("list_project_ci_runs", "Read public GitHub Actions runs from the pinned repository by exact commit SHA. Includes push and dispatch events.",
  projectInput.extend({ commitId: head, page: z.number().int().min(1).max(50).default(1) }), readOnly,
  async ({ projectId, commitId, page }) => githubRuns(await pickProject(projectId, []), commitId, page));
const githubId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
tool("preview_release_dispatch", "Preview a locally pinned GitHub signing or publishing workflow at an exact branch tip.",
  projectInput.extend({ request: releaseRequest }), { ...taskAction, openWorldHint: true },
  ({ projectId, request }) => previewReleaseDispatch(projectId, request));
tool("apply_release_dispatch", "After an explicit user instruction, submit an exact signing or publication preview. GitHub environment approvals remain in force.",
  z.strictObject({ dispatchId: taskId, checksum, confirmDispatch: z.literal(true) }), { ...taskAction, destructiveHint: true },
  ({ dispatchId, checksum }) => applyReleaseDispatch(dispatchId, checksum));
tool("get_release_dispatch_status", "Read the local dispatch receipt and the matching GitHub run by exact workflow, branch and SHA.",
  z.strictObject({ dispatchId: taskId, runId: githubId.optional() }), { ...readOnly, openWorldHint: true },
  ({ dispatchId, runId }) => releaseDispatchStatus(dispatchId, runId));
tool("get_project_release_draft", "Read authenticated draft and uploaded asset digests by exact tag and target SHA.",
  projectInput.extend({ expectedHead: head, tag: releaseTag, releaseId: githubId.optional(), page: z.number().int().min(1).max(50).default(1) }),
  { ...readOnly, openWorldHint: true }, async ({ projectId, expectedHead, tag, releaseId, page }) =>
    readReleaseDraft(await pickProject(projectId, []), expectedHead, tag, releaseId, page));
tool("get_project_git_log", "Read recent commit metadata from the current project branch.",
  projectInput.extend({ limit: z.number().int().min(1).max(30).default(10) }), readOnly,
  async ({ projectId, limit }) => ({ projectId, commits: await gitLog(await pickProject(projectId, []), limit) }));
tool("get_commit_info", "Read metadata for a commit reachable from the current branch.",
  projectInput.extend({ commitId: head }), readOnly,
  async ({ projectId, commitId }) => ({ projectId, commit: await commitDetails(await pickProject(projectId, []), commitId) }));
tool("list_build_artifacts", "List metadata of explicitly named local outputs or copy a matching artifact into the owner export directory.",
  projectInput.extend({ checkRunId: taskId.optional(), copy: z.strictObject({ path: relativePath, checksum }).optional() }), taskAction,
  ({ projectId, checkRunId, copy }) => checkRunId ? checkArtifacts(projectId, checkRunId, copy) : buildArtifacts(projectId, copy));

if (process.platform === "win32") {
  const inbox = join(homedir(), ".codex-bridge-maintenance");
  async function maintenanceTool<T>(action: () => Promise<T>) {
    try { return await action(); }
    catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(error instanceof MaintenanceError ? error.message : "Local maintenance evidence is unavailable or invalid.");
    }
  }
  tool("request_bridge_maintenance", "Queue the exact owner-approved registered Bridge upgrade for the local owner executor.",
    z.strictObject({ buildRunId: z.string().regex(maintenanceRun), receiptSha256: z.string().regex(maintenanceDigest),
      bridgeVersion: z.string().regex(maintenanceVersion) }),
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    input => maintenanceTool(async () => {
      const project = await pickProject("codex-bridge", []);
      if (!project.allowTasks || !project.buildRunner || !project.directEngineering) throw new BridgeError("Registered Bridge maintenance checks are unavailable.");
      return requestMaintenance({ inbox, state: stateRoot, installed: import.meta.dirname,
        project: { root: project.root, checks: project.directEngineering.localChecks } }, input);
    }));
  tool("get_bridge_maintenance_status", "Read the local maintenance queue and owner outcome by request ID.",
    z.strictObject({ requestId: z.string().regex(maintenanceDigest) }), readOnly,
    ({ requestId }) => maintenanceTool(() => maintenanceStatus(inbox, requestId)));
}
tool("list_sessions", "List owner-shared saved Codex sessions with an exact approved project directory.",
  sessionProject, readOnly, ({ projectId, profileId }) => listSessions(projectId, profileId));
tool("get_session_info", "Read saved session metadata without loading a turn or exposing transcripts or paths.",
  sessionInput, readOnly, ({ projectId, sessionId, profileId }) => sessionInfo(projectId, sessionId, profileId));
tool("get_session_history", "Read a bounded recent selection of redacted user and assistant text when the owner permits export.",
  sessionInput.extend({ limit: z.number().int().min(1).max(30).default(15) }),
  readOnly, ({ projectId, sessionId, limit, profileId }) => sessionHistory(projectId, sessionId, limit, profileId));
tool("attach_session", "Select a completed point in an owner-approved existing Codex session for a separate fork. Pass attachmentId explicitly to ask_codex or start_task.",
  sessionInput, taskAction, ({ projectId, sessionId, profileId }) => attachSession(projectId, sessionId, profileId));
tool("get_active_session", "Read the attachment selected by explicit project and attachment ID.",
  projectInput.extend(attachment.shape), readOnly,
  async ({ projectId, attachmentId }) => ({ ...await activeSession(projectId, attachmentId), latestTask: attachmentActivity(attachmentId) }));
tool("detach_session", "Revoke one attachment ID for new or queued work.",
  attachment, taskAction, ({ attachmentId }) => detachSession(attachmentId));
tool("get_runtime_info", "Read Codex CLI version, authentication type, local account fingerprint and model preference without starting a turn.",
  z.strictObject(profileSelector), readOnly, ({ profileId }) => runtimeInfo(profileId));
tool("get_task_usage", "Read measured task tokens and thread counters when Codex reported them.",
  lookupInput, readOnly, ({ taskId }) => taskUsage(taskId));
tool("get_session_usage", "Read Codex token totals observed during Bridge tasks for this Codex thread ID.",
  z.strictObject({ sessionId: taskId, ...profileSelector }), readOnly, ({ sessionId, profileId }) => sessionUsage(sessionId, profileId));

tool("list_codex_models", "Discover reported models and supported reasoning effort for a profile without starting a model turn.",
  z.strictObject({ ...profileSelector, refresh: z.boolean().optional() }), readOnly, ({ profileId, refresh }) => listModels(profileId, refresh));
tool("get_codex_account_limits", "Read the official quota snapshot for a profile. No retries, resets or account changes.",
  z.strictObject(profileSelector), readOnly, ({ profileId }) => accountLimits(profileId));

const profileInput = z.strictObject({ profileId });
tool("list_codex_profiles", "List registered Codex profiles for this private connector.", noArguments, readOnly, listProfiles);
tool("get_codex_profile_info", "Read a registered profile policy and compare its expected and observed opaque account fingerprints.", profileInput, readOnly,
  ({ profileId }) => profileInfo(profileId));
tool("get_codex_profile_status", "Check the selected Codex profile login and verify its expected account.", profileInput, readOnly,
  async ({ profileId }) => profileStatus(await profilePolicy(profileId)));
tool("get_codex_profile_usage", "Total recorded task usage for one Codex profile. Account limits are unavailable.", profileInput, readOnly,
  ({ profileId }) => profileUsage(profileId));

tool("list_recent_codex_sessions", "List only sessions explicitly shared for usage metadata, with no transcript.",
  sessionProject, readOnly, ({ projectId, profileId }) => listUsageSessions(projectId, profileId));
tool("get_session_token_usage", "Read bounded aggregate token counters from an explicitly shared saved session.",
  sessionInput, readOnly, async ({ projectId, sessionId, profileId }) => {
    const { stats, ...info } = await ordinarySessionUsage(projectId, sessionId, profileId);
    return { ...info, total: stats?.total ?? null, turns: stats?.turns.slice(-40).map(({ turnId, model, endedAt, tokens }) =>
      ({ turnId, model, completed: endedAt !== null, usageAvailable: tokens !== null })) ?? [], truncated: (stats?.turns.length ?? 0) > 40 };
  });
const usageTurn = sessionInput.extend({ turnId: taskId });
tool("get_turn_usage", "Read available measured token deltas for one explicitly shared session turn.",
  usageTurn, readOnly, async ({ projectId, sessionId, profileId, turnId }) => {
    const { stats, ...info } = await ordinarySessionUsage(projectId, sessionId, profileId);
    return { ...info, turn: stats?.turns.find((turn) => turn.turnId === turnId) ?? null };
  });
const usageReference = z.union([lookupInput.extend(profileSelector), usageTurn]);
tool("compare_task_usage", "Compare existing measured Bridge tasks or permitted ordinary turns. Price is a published rate reference for the chosen speed.",
  z.strictObject({ left: usageReference, right: usageReference, pricingMode: z.enum(["standard", "fast", "ultrafast"]).default("standard") }),
  readOnly, ({ left, right, pricingMode }) => compareUsage(left, right, pricingMode));
tool("get_usage_summary", "Aggregate bounded completed Bridge work by UTC day, project, model and context mode.",
  profileInput.extend({ days: z.number().int().min(1).max(90).default(14) }), readOnly,
  ({ profileId, days }) => usageSummary(profileId, days));

if (process.argv[2] === "maintenance-probe" && process.argv.length === 3) {
  console.log(JSON.stringify({ bridgeVersion: manifest.version, addonSha256: windowsJobAddonDigest() || null }));
} else if (process.argv[2] === "monitor-quota") {
  // Local owner-only invocation by Codex Monitor. Do not start the MCP scheduler.
  try {
    if (process.argv.length !== 4) throw new BridgeError("Use monitor-quota <profile>.");
    const id = profileId.parse(process.argv[3]);
    const result = await accountLimits(id);
    if (result.status !== "reported" || result.identityVerified !== true || result.profileId !== id) {
      console.log(JSON.stringify({ profileId: id, status: "unavailable" }));
    } else {
      console.log(JSON.stringify({
        profileId: id, identityVerified: true, status: result.status, source: result.source,
        bridgeCache: result.bridgeCache, observedAt: result.observedAt, buckets: result.buckets,
      }));
    }
  } catch {
    console.log(JSON.stringify({ status: "unavailable" }));
    process.exitCode = 1;
  }
} else if (process.argv[2] === "test-windows-notification") {
  if (!process.stdin.isTTY || process.argv.length !== 4 || !(await testWindowsNotification(process.argv[3]))) {
    process.stderr.write("Sound test unavailable. Use an interactive Windows terminal and choose success, failure, quota or intervention.\n");
    process.exitCode = 1;
  } else console.log("Windows sound requested.");
} else if (process.argv[2] === "provision-sdk") {
  try {
    if (!process.stdin.isTTY || process.argv.length !== 4) throw new BridgeError("Use provision-sdk <recipe-id> in the local owner terminal.");
    console.log(JSON.stringify(await provisionSdk(sdkRecipe.parse(process.argv[3]))));
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "SDK provisioning failed. Check the recipe ID, official source and local network access.") + "\n");
    process.exitCode = 1;
  }
} else if (["approve-task-input", "remove-task-input"].includes(process.argv[2])) {
  const privateApproval = process.argv[2] === "approve-task-input" && process.argv.length > 5;
  try {
    if (!process.stdin.isTTY) throw new BridgeError("Use the local owner terminal.");
    if (privateApproval && (process.argv[5] !== "--private-replay-role" || process.argv.length !== 7))
      throw new BridgeError("Invalid input approval options.");
    if (process.argv[2] === "approve-task-input")
      console.log(JSON.stringify(await approveTaskInput(projectId.parse(process.argv[3]), process.argv[4],
        privateApproval ? privateReplayRole.parse(process.argv[6]) : undefined)));
    else {
      await removeTaskInput(taskId.parse(process.argv[3]));
      console.log("Input approval removed.");
    }
  } catch (error) {
    process.stderr.write((!privateApproval && error instanceof BridgeError ? redact(error.message) : "Input approval could not be changed.") + "\n");
    process.exitCode = 1;
  }
} else if (process.argv[2] === "release-interrupted-direct-project") {
  try {
    if (!process.stdin.isTTY || process.argv[4] !== "--confirmed-workers-stopped")
      throw new BridgeError("Use a local terminal and confirm that all workers from this task have stopped.");
    console.log(JSON.stringify(releaseInterruptedProject(process.argv[3])));
  } catch (error) { process.stderr.write((error instanceof BridgeError ? error.message : "Direct reservation recovery failed.") + "\n"); process.exitCode = 1; }
} else if (process.argv[2] === "recover-task-checkpoint") {
  try { console.log(JSON.stringify(await recoverTaskCheckpoint(taskId.parse(process.argv[3]), checksum.parse(process.argv[4])))); }
  catch (error) { process.stderr.write((error instanceof BridgeError ? error.message : "Checkpoint recovery failed.") + "\n"); process.exitCode = 1; }
} else if (process.argv[2] === "inspect-profile-account") {
  const profile = await profilePolicy(profileId.parse(process.argv[3]));
  console.log(JSON.stringify(await inspectAccount({ ...profile, enabled: true })));
} else if (["apply-structural-operation", "recover-structural-operation"].includes(process.argv[2])) {
  try {
    const operationId = taskId.parse(process.argv[3]), hash = checksum.parse(process.argv[4]);
    console.log(JSON.stringify(await (process.argv[2] === "apply-structural-operation"
      ? applyStructure(operationId, hash) : recoverStructure(operationId, hash))));
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "Local structural operation failed.") + "\n");
    process.exitCode = 1;
  }
} else if (["save-project-archive", "restore-project-archive"].includes(process.argv[2])) {
  try {
    const archiveId = taskId.parse(process.argv[3]), hash = checksum.parse(process.argv[4]);
    console.log(JSON.stringify(await (process.argv[2] === "save-project-archive"
      ? saveProjectArchive(archiveId, hash) : restoreProjectArchive(archiveId, hash))));
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "Local archive operation failed.") + "\n");
    process.exitCode = 1;
  }
} else if (process.argv[2] === "resolve-git-action") {
  try {
    console.log(JSON.stringify(await resolveGitAction(taskId.parse(process.argv[3]), head.parse(process.argv[4]))));
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "Local Git recovery failed.") + "\n");
    process.exitCode = 1;
  }
} else if (process.argv[2] === "approve-git-push") {
  try {
    console.log(JSON.stringify(await approveGitPush(taskId.parse(process.argv[3]), checksum.parse(process.argv[4]))));
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "Local Git approval failed.") + "\n");
    process.exitCode = 1;
  }
} else if (process.argv[2] === "active-tasks") {
  // The existing tunnel launcher expects one count before recycling its worker.
  console.log(activeTaskCount() + activeCheckCount());
} else if (["approve", "export-patch", "approve-patch", "export-workspace", "materialize-workspace"].includes(process.argv[2])) {
  try {
    const id = taskId.parse(process.argv[3]);
    if (process.argv[2] === "approve") await approve(id);
    else if (process.argv[2] === "approve-patch") await approvePatch(id);
    else {
      const destination = z.string().min(1).parse(process.argv[4]);
      if (process.argv[2] === "export-workspace") await exportWorkspace(id, destination);
      else if (process.argv[2] === "materialize-workspace") await materializeWorkspace(id, destination);
      else await exportPatch(id, destination);
    }
  } catch (error) {
    process.stderr.write((error instanceof BridgeError ? error.message : "Local Bridge command failed.") + "\n");
    process.exitCode = 1;
  }
} else if (process.argv.length > 2) {
  process.stderr.write("Unknown Bridge command. Use approve, export-patch, approve-patch, export-workspace, materialize-workspace or launch without arguments for MCP.\n");
  process.exitCode = 1;
} else {
  await server.connect(new StdioServerTransport());
  startCheckScheduler();
  const stopNotifications = startWindowsTaskNotifications(stateRoot, async () => (await configuration()).projects.map(project => project.id));
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await Promise.all([shutdown(), shutdownChecks()]);
    stopNotifications();
    await server.close();
    process.stdin.pause();
  }
  process.stdin.once("end", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
}
