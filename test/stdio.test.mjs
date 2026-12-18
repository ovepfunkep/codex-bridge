import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer as httpsServer } from "node:https";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entryPoint = fileURLToPath(new URL("../plugins/codex-bridge/dist/index.mjs", import.meta.url));
const manifest = (await import("../plugins/codex-bridge/plugin.json", { with: { type: "json" } })).default;
const registeredFixtures = process.env.BRIDGE_TEST_REQUIRE_FIXTURES === "1";
// MXC can supply its own TEMP with braces in an ancestor directory. The registered
// recipe creates this directory inside its disposable snapshot before launching Node.
const fixtureTemp = registeredFixtures ? fileURLToPath(new URL("../bridge-runtime/temp", import.meta.url)) : await realpath(tmpdir());
if (registeredFixtures) {
  assert.equal(process.platform, "win32");
  const physical = await realpath(fixtureTemp).catch(() => null);
  assert.ok(physical && relative(fixtureTemp, physical) === "", "Registered fixture scratch must be a physical directory.");
  assert.ok(!/[[\]{}*?]/.test(fixtureTemp), "Registered fixture scratch contains MXC pattern characters.");
  for (const name of ["CODEX_BRIDGE_GIT", "CODEX_BRIDGE_FIXTURE_CLI", "CODEX_BRIDGE_TEST_CHECK_ENGINE"]) {
    assert.ok(isAbsolute(process.env[name] ?? ""), name + " is required for the Windows fixture suite.");
  }
}

async function connect(env) {
  const client = new Client({ name: "bridge-smoke-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPoint],
    env: { ...process.env, ...env },
  });
  await client.connect(transport);
  client.bridgePid = transport.pid;
  return client;
}

test("stdio exposes the supported tools with object input schemas and stable diagnostics", async (t) => {
  const client = await connect();
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const names = [
    "probe_mcp_image", "wait_for_task", "wait_for_check", "describe_bridge_tool", "run_check_profile", "get_check_profile_status", "preview_project_archive",
    "apply_project_archive", "restore_project_archive", "get_project_archive_status", "preview_structural_operation",
    "apply_structural_operation", "recover_structural_operation", "get_structural_operation",
    "start_browser_preview",
    "get_preview_report",
    "get_preview_image", "read_local_experiment_artifact", "list_local_experiment_artifacts",
    "preview_git_action", "apply_git_action", "get_git_action",
    "preview_release_dispatch", "apply_release_dispatch", "get_release_dispatch_status", "get_project_release_draft",
    "list_project_operations", "get_project_operation", "inspect_project_operation", "recover_project_operation", "get_project_capabilities", "inspect_direct_development", "get_bridge_limits",
    "fetch_project_remote", "get_project_sync_status", "list_project_ci_runs",
    "prepare_text_edits", "list_project_changed_files", "get_project_staged_diff",
    "get_check_status", "get_check_results", "get_check_logs", "cancel_check",
    "apply_workspace_to_project", "revert_project_operation", "create_project_commit", "push_project_changes", "start_review",
    "get_project_git_log", "get_commit_info", "list_build_artifacts",
    "search_project_code", "read_file_range", "read_file_content", "get_file_info", "create_workspace", "list_workspaces", "get_workspace_info",
    "get_workspace_status", "get_workspace_diff", "close_workspace", "prepare_workspace_export", "prepare_patch", "apply_patch",
    "prepare_codex_import", "list_project_checks", "run_project_checks", "list_recent_codex_sessions", "get_session_token_usage",
    "get_turn_usage", "compare_task_usage", "get_usage_summary",
    "ask_codex", "cancel_task", "recover_direct_task", "get_bridge_info", "get_diff", "get_task_checkpoint_omissions", "read_task_file", "get_project_context",
    "get_task_result", "get_task_status", "get_task_by_request", "get_sdk_inventory", "list_projects", "ping", "read_project_files", "send_feedback", "start_task", "preflight_task",
    "list_project_tree", "search_project_docs", "get_project_git_status", "get_project_git_diff", "list_sessions",
    "get_session_info", "get_session_history", "attach_session", "get_active_session", "detach_session",
    "get_runtime_info", "get_task_usage", "get_session_usage", "list_codex_models", "get_codex_account_limits", "list_codex_profiles", "get_codex_profile_info", "get_codex_profile_status", "get_codex_profile_usage",
  ];
  if (process.platform === "win32") names.push("request_bridge_maintenance", "get_bridge_maintenance_status");
  assert.deepEqual(tools.map(({ name }) => name).sort(), names.sort());
  assert.ok(tools.every(tool => tool.inputSchema.type === "object"));
  const emptySchemaTools = tools.filter(tool => Object.keys(tool.inputSchema.properties ?? {}).length === 0)
    .map(tool => tool.name).sort();
  assert.deepEqual(emptySchemaTools, ["get_bridge_info", "list_codex_profiles", "list_projects", "ping", "probe_mcp_image"].sort());
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  const patch = schema("prepare_patch");
  assert.deepEqual(patch.required.sort(), ["changes", "description", "reason"]);
  assert.equal(patch.additionalProperties, false);
  assert.deepEqual(Object.keys(patch.properties).sort(), ["workspaceId", "baseRevision", "projectId", "expectedHead", "description", "reason", "changes"].sort());
  assert.deepEqual(patch.properties.changes.items.required.sort(), ["content", "path"]);
  assert.equal(patch.properties.changes.items.additionalProperties, false);
  assert.ok(patch.properties.changes.items.properties.expectedHash.description.includes("Required"));
  const profile = schema("run_check_profile");
  assert.deepEqual(profile.required, ["profileId"]);
  assert.deepEqual(Object.keys(profile.properties).sort(), ["profileId", "workspaceId", "revision", "projectId", "expectedHead"].sort());
  const base = { workspaceId: "755db088-56de-4431-a552-bcd6e228bd50", description: "Contract fixture", reason: "Validate", changes: [{path:"example.txt",content:"fixture"}] };
  const invalidCases = [
    ["prepare_patch", base, /baseRevision/],
    ["prepare_patch", {...base,baseRevision:0,projectId:"demo"}, /exactly one/],
    ["prepare_patch", {...base,baseRevision:0,changes:[{path:"example.txt",content:"fixture",expectedHash:null}]}, /expectedHash/],
    ["prepare_patch", {projectId:"demo",expectedHead:"a".repeat(40),description:"Fixture",reason:"Validate",changes:[{path:"example.txt",content:"fixture"}]}, /expectedHash/],
    ["prepare_patch", {projectId:"demo",expectedHead:"a".repeat(40),description:"Fixture",reason:"Validate",changes:[{path:"example.txt",content:null,expectedHash:null}]}, /content/],
    ["run_check_profile", {profileId:"quick",workspaceId:base.workspaceId}, /revision/],
    ["run_check_profile", {profileId:"quick",projectId:"demo"}, /expectedHead/],
  ];
  for (const [name,args,expected] of invalidCases) {
    const result = await client.callTool({name, arguments:args});
    assert.equal(result.isError,true);
    assert.match(result.content[0].text,expected);
  }
  const first = await client.callTool({ name: "ping" });
  const second = await client.callTool({ name: "ping" });
  assert.match(first.content[0].text, /Связь с Codex Bridge установлена\. ID проверки: [0-9a-f-]{36}$/);
  assert.notEqual(first.content[0].text, second.content[0].text);
  assert.equal((await client.callTool({ name: "ping", arguments: { command: "anything" } })).isError, true);
  const docs = await call(client, "describe_bridge_tool", { name: "run_project_checks" });
  assert.equal(docs.inputSchema.properties.selection.properties.repeat.maximum, 5);
  assert.equal(docs.inputSchema.properties.baseRevision, undefined);
  assert.equal(docs.examples[0].revision, 2);
  assert.deepEqual((await call(client, "describe_bridge_tool", {})).tools, names);
  const invalid = await client.callTool({ name: "run_project_checks", arguments: { checkId: "typecheck", baseRevision: 0 } });
  assert.match(invalid.content[0].text, /baseRevision/);
});

const fixtureCli = process.env.CODEX_BRIDGE_FIXTURE_CLI;
if (process.env.BRIDGE_TEST_REQUIRE_HARDLINKS === "1") {
  assert.ok(isAbsolute(fixtureCli ?? ""), "Owner hardlink acceptance needs the synthetic CLI.");
}
const realCli = process.env.CODEX_BRIDGE_TEST_CLI;
const fixtureKey = Buffer.alloc(32, 19);
const fingerprint = email => "acct_" + createHmac("sha256", fixtureKey).update("codex-chatgpt-email-v1\0" + email).digest("hex").slice(0, 32);
const binding = id => ({ expectedAccountFingerprint: fingerprint(id + "-fixture@example.invalid") });

async function fixtureHardlink(source, target) {
  try {
    await link(source, target);
    return true;
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
    return false;
  }
}

function requireLinkEvidence(t, available, sample) {
  if (!available) {
    assert.ok(registeredFixtures && process.env.BRIDGE_TEST_REQUIRE_HARDLINKS !== "1",
      "Owner hardlink check requires a link-capable fixture directory for " + sample);
    t.diagnostic("Hardlink creation denied for " + sample + ". Separate owner hardlink acceptance required.");
  }
  return available;
}

async function fixture(t, cli, extra = {}) {
  const scratch = await mkdtemp(join(fixtureTemp, "bridge-test-"));
  const project = join(scratch, "project");
  const state = join(scratch, "state");
  await mkdir(project);
  await writeFile(join(project, "example.txt"), "Bridge fixture 37\n");
  await writeFile(join(project, "credential-sample.txt"), "api_key=" + "ghp_" + "ABCDEFGHIJKLMNOPQRST\n");
  await writeFile(join(scratch, "outside.txt"), "outside-only\n");
  const projectLink = await fixtureHardlink(join(scratch, "outside.txt"), join(project, "hardlink.txt"));
  const config = join(scratch, "projects.json");
  const exportRoot = join(scratch, "exports");
  await mkdir(exportRoot);
  const nativePin = fixtureCli && cli === fixtureCli && process.env.BRIDGE_TEST_NATIVE_JOB_PIN;
  await writeFile(config, JSON.stringify({ ...(nativePin ? { windowsJobSupervisor: JSON.parse(nativePin) } : {}),
    ...(fixtureCli && cli === fixtureCli ? { codexProfiles: { sonya: { ...binding("sonya"), enabled: true, readProjects: ["demo", "read-only"], editProjects: ["demo"] } } } : {}), workspaceExportDirectory: exportRoot, projects: [
    { id: "demo", label: "Demo", root: project, files: ["example.txt", "hardlink.txt", "credential-sample.txt", "new file.txt", "empty.txt"], allowTasks: true,
      directEngineering: { allowCreate: true, allowDelete: true, localChecks: [{ id: "typecheck", instructions: "Review then run locally." }] } },
    { id: "read-only", label: "Read", root: project, files: ["example.txt"] },
  ] }));
  const fixtureHome = fixtureCli && cli === fixtureCli ? { CODEX_BRIDGE_SONYA_HOME: join(scratch, "codex-home") } : {};
  if (fixtureHome.CODEX_BRIDGE_SONYA_HOME) {
    await mkdir(state);
    await writeFile(join(state, "account-identity.key"), fixtureKey);
    await mkdir(fixtureHome.CODEX_BRIDGE_SONYA_HOME);
    await writeFile(join(fixtureHome.CODEX_BRIDGE_SONYA_HOME, "auth.json"), "sonya-fixture@example.invalid");
  }
  const env = { CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config, CODEX_BRIDGE_CLI: cli, ...fixtureHome, ...extra };
  const client = await connect(env);
  t.after(() => client.close());
  return { client, project, state, scratch, config, exportRoot, projectLink, env };
}

async function call(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content[0]?.text);
  return result.structuredContent;
}

async function rejected(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, JSON.stringify(result.content));
}

test("published MCP contracts complete a checked workspace integration", {
  skip: !process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE, timeout: 60_000
}, async t => {
  const {client,project,config} = await fixture(t,"");
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git,args,{cwd:project,encoding:"utf8",stdio:"pipe"}).trim();
  run("init","-b","main");
  run("config","user.name","Bridge Contract Fixture");
  run("config","user.email","bridge-contract@example.invalid");
  run("config","core.autocrlf","false");
  run("add","--","example.txt");
  run("commit","-m","Contract base");
  const expectedHead = run("rev-parse","HEAD"), projectId = "demo";
  const owner = JSON.parse(await readFile(config,"utf8"));
  owner.buildRunner = {dockerExecutable:process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE};
  owner.projects[0].buildRunner = {imageId:"sha256:"+"a".repeat(64),inputs:["example.txt"]};
  owner.projects[0].workflow = {branch:"main"};
  owner.projects[0].directEngineering.localChecks = [{id:"web-build",recipe:"web-build",instructions:"Contract fixture",timeoutSeconds:15}];
  owner.projects[0].directEngineering.checkProfiles = {contract:[{checkId:"web-build"}]};
  await writeFile(config,JSON.stringify(owner));
  const {workspaceId} = await call(client,"create_workspace",{projectId,files:["example.txt"]});
  const changes = [{path:"example.txt",content:"Bridge contract checked\n"}];
  const proposal = await call(client,"prepare_patch",{workspaceId,baseRevision:0,description:"Contract patch",reason:"Fixture",changes});
  await rejected(client,"apply_patch",{patchId:proposal.patchId,approvalHash:"0".repeat(64)});
  const {revision} = await call(client,"apply_patch",{patchId:proposal.patchId,approvalHash:proposal.approvalHash});
  assert.equal(revision,1);
  assert.equal(await readFile(join(project,"example.txt"),"utf8"),"Bridge fixture 37\n");
  const profile = await call(client,"run_check_profile",{workspaceId,revision,profileId:"contract"});
  const checkRunId = profile.checks[0].checkRunId;
  let result;
  for(let i=0;i<5;i++){
    result=await call(client,"wait_for_check",{checkRunId,timeoutMs:8000});
    if(result.status !== "running" && result.status !== "queued") break;
  }
  assert.equal(result.status,"completed",JSON.stringify(result));
  assert.equal(result.sourceChanged,false);
  const receipt = await call(client,"prepare_workspace_export",{workspaceId});
  assert.equal(receipt.checkEvidence[0].checkRunId,checkRunId);
  const {checksum} = await call(client,"get_workspace_diff",{workspaceId});
  const transfer={workspaceId,baseRevision:revision,checksum,expectedHead,description:"Contract integration"};
  const preview=await call(client,"apply_workspace_to_project",transfer);
  assert.equal(preview.applicable,true,JSON.stringify(preview));
  await rejected(client,"apply_workspace_to_project",{...transfer,previewOnly:false,checksum:"0".repeat(64)});
  const integrated=await call(client,"apply_workspace_to_project",{...transfer,previewOnly:false});
  assert.equal(integrated.status,"applied",JSON.stringify(integrated));
  assert.equal(await readFile(join(project,"example.txt"),"utf8"),changes[0].content);
});

test("isolated preflight blocks missing input, missing snapshot and unverified javac before task creation", async t => {
  const {client,state} = await fixture(t,"");
  const input = {projectId:"demo",files:["example.txt"],inputIds:["4e90f059-41eb-44bd-bef7-69ee870cd907"],
    requirements:{files:[{path:"missing.txt"}],tools:[{name:"javac"},{name:"python",required:false}]}};
  const report = await call(client,"preflight_task",input);
  assert.equal(report.ready,false);
  assert.equal(report.modelInvoked,false);
  assert.deepEqual(report.blockers.map(b=>b.type),["input_unavailable","snapshot_file_unavailable","runtime_unverified"]);
  assert.equal(report.warnings[0].tool,"python");
  assert.deepEqual(report.agentTools, ["javac","python"].map(name => ({name,scope:"agent_sandbox",verified:false})));
  const start = await call(client,"start_task",{...input,prompt:"Synthetic preflight"});
  assert.equal(start.ready,false);
  assert.equal(start.taskId,undefined);
  const db = new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM tasks").get().count,0); } finally { db.close(); }
});

test("registered runner preflight binds the project recipe and input set independently of agent tool requirements", async t => {
  const {client,project,config,scratch} = await fixture(t,"");
  const owner = JSON.parse(await readFile(config,"utf8"));
  const files = ["web/package-lock.json","web/tsconfig.json"];
  await mkdir(join(project,"web"));
  for (const file of files) await writeFile(join(project,file),"{}");
  const dependencies = join(scratch,"seed");
  await mkdir(dependencies);
  const sha = value => createHash("sha256").update(value).digest("hex");
  owner.buildRunner = {appServer:{executable:process.execPath, checksum:sha(await readFile(process.execPath))}};
  Object.assign(owner.projects[0], {files, trustedDeveloper:true, buildRunner:{inputs:files, taskCheckIds:["types", "bridge-tests"],
    appServer:{dependencies,lockfileSha256:sha("{}")}}, directEngineering:{
    localChecks:[{id:"types",recipe:"typecheck",instructions:"Typecheck fixture."},
      {id:"bridge-tests",recipe:"bridge-tests",instructions:"Bridge fixture suite."}]}});
  await writeFile(config,JSON.stringify(owner));
  const probe = (registeredCheck, selection = files) => call(client,"preflight_task",{projectId:"demo",files:selection,
    requirements:{registeredCheck,tools:[{name:"javac"}]}});
  const result = await probe("types");
  assert.equal(result.ready,false);
  assert.equal(result.registeredCheck.registration,process.platform === "win32" ? "available" : "unavailable");
  assert.equal(result.registeredCheck.executionVerified,false);
  assert.ok(result.blockers.some(problem => problem.tool === "javac" && problem.type === "runtime_unverified"));
  for (const report of [await probe("other"), await probe("types",files.slice(1)), await probe("bridge-tests")]) {
    assert.ok(report.blockers.some(problem => problem.type === "registered_check_unavailable"));
    assert.equal(report.modelInvoked,false);
  }
  await writeFile(join(project, "web/package-lock.json"), '{"changed":true}');
  assert.equal((await probe("types")).registeredCheck.registration, "unavailable");
});

test("the registered check receipt binds the checked bytes to the terminal checkpoint", { skip: !fixtureCli || process.platform !== "win32", timeout: 60_000 }, async t => {
  const {client,project,config,scratch} = await fixture(t, fixtureCli);
  const owner = JSON.parse(await readFile(config, "utf8"));
  const baseline = { "web/package-lock.json": "{}", "web/tsconfig.json": "{}", "web/app.ts": "export const value = 1;\n" };
  const files = Object.keys(baseline);
  const dependencies = join(scratch, "seed");
  await mkdir(join(project, "web"));
  await mkdir(dependencies);
  for (const [file, text] of Object.entries(baseline)) await writeFile(join(project, file), text);
  await writeFile(join(scratch, "codex-home", "quota-available.txt"), "");
  const sha = value => createHash("sha256").update(value).digest("hex");
  owner.buildRunner = { appServer: { executable: fixtureCli, checksum: sha(await readFile(fixtureCli)) } };
  Object.assign(owner.projects[0], { files, trustedDeveloper: true, buildRunner: {
    inputs: files, taskCheckIds: ["types"], appServer: { dependencies, lockfileSha256: sha(baseline["web/package-lock.json"]) },
  }, directEngineering: { localChecks: [{id:"types", recipe:"typecheck", instructions:"Fixture protocol", timeoutSeconds:10}] } });
  await writeFile(config, JSON.stringify(owner));
  const expectedHash = sha(JSON.stringify([...files].sort().map(path => [path, sha(path === "web/app.ts" ? "export const value = 2;\n" : baseline[path])])));
  for (const [variant, expectedStatus] of [["pass", "passed"], ["edit after check", "stale"], ["none", "not_requested"]]) {
    const request = await call(client, "start_task", { projectId:"demo", files, profileId:"sonya",
      requirements:{registeredCheck:"types"}, prompt:"Fixture mailbox: " + variant });
    assert.ok(request.taskId, JSON.stringify(request.blockers));
    const terminal = await completed(client, request.taskId, 20_000);
    const receipt = terminal.result?.registeredCheck;
    assert.equal(receipt?.status, expectedStatus, variant + ": " + taskDiagnostic(terminal));
    assert.equal(receipt.checkId, "types");
    assert.equal(terminal.state, expectedStatus === "passed" ? "completed" : "failed", taskDiagnostic(terminal));
    assert.equal(terminal.integrationReady, expectedStatus === "passed");
    assert.equal(terminal.checkpoint.complete, true);
    if (expectedStatus !== "not_requested") {
      assert.equal(receipt.sourceHash, expectedHash);
      assert.match(receipt.registrationHash, /^[a-f0-9]{64}$/);
      assert.match(receipt.checkRunId, /^[0-9a-f-]{36}$/);
      assert.equal(receipt.exitCode, 0);
    }
    if (expectedStatus === "passed") assert.equal(receipt.checkpointChecksum, terminal.checkpoint.checksum);
    else assert.equal(receipt.checkpointChecksum, undefined);
  }
});

test("isolated task reads approved JSON and JPEG without putting them in its checkpoint", {skip:!fixtureCli}, async t => {
  const {client,state,config} = await fixture(t,fixtureCli);
  await writeFile(join(dirname(state),"codex-home","quota-available.txt"),"");
  const policy = JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].trustedDeveloper = true;
  await writeFile(config,JSON.stringify(policy));
  const inputs = [
    ["4e90f059-41eb-44bd-bef7-69ee870cd907","capture.jpg",Buffer.from([255,216,255,1])],
    ["a9e60249-b8ed-4371-b757-87db2de25a87","case.json",Buffer.from('{"fixture":42}')],
  ];
  await mkdir(join(state,"task-inputs"));
  for (const [id,name,bytes] of inputs) {
    await writeFile(join(state,"task-inputs",id+".data"),bytes);
    await writeFile(join(state,"task-inputs",id+".json"),JSON.stringify({name,projectId:"demo",bytes:bytes.length,
      sha256:createHash("sha256").update(bytes).digest("hex"),expires:Date.now()+60000}));
  }
  const args = {projectId:"demo",files:["example.txt"],inputIds:inputs.map(([id])=>id)};
  const ready = await call(client,"preflight_task",args);
  assert.equal(ready.ready,true,JSON.stringify(ready.blockers));
  const task = await call(client,"start_task",{...args,prompt:"Fixture approved inputs"});
  const outcome = await completed(client,task.taskId);
  assert.equal(outcome.state, "completed", taskDiagnostic(outcome));
  assert.equal(outcome.checkpoint.complete,true);
  assert.deepEqual((await call(client,"get_diff",{taskId:task.taskId})).review.files.map(f=>f.path),["example.txt"]);
  await assert.rejects(() => readdir(join(state,"workspaces",task.taskId,"work",".bridge-inputs")),{code:"ENOENT"});
});

function taskDiagnostic(row = {}) {
  return JSON.stringify({ taskId: row.taskId, state: row.state, reason: row.completionReason,
    exitCode: row.result?.exitCode, check: row.result?.registeredCheck?.status, lastEvent: row.events?.at(-1)?.event,
    detail: row.completionReason === "PROJECT_OR_WORKSPACE_REJECTED" ? row.result?.errorDetail : undefined });
}

async function completed(client, taskId, timeLimit = 12_000) {
  const deadline = Date.now() + timeLimit;
  let row;
  while (Date.now() < deadline) {
    row = await call(client, "get_task_result", { taskId });
    if (!["running", "cancelling"].includes(row.state)) return row;
    await delay(100);
  }
  assert.fail("Task did not reach a terminal state. " + taskDiagnostic(row));
}

test("project policy blocks traversal, aliases, arbitrary files, hardlinks and read-only edits", async (t) => {
  const { client } = await fixture(t, "");
  const { projects } = await call(client, "list_projects");
  assert.deepEqual(projects.map(({ projectId }) => projectId), ["demo", "read-only"]);
  const { files } = await call(client, "get_project_context", { projectId: "demo" });
  assert.equal(files[0], "example.txt");
  const read = (paths) => ({ projectId: "demo", files: paths });
  const reply = await call(client, "read_project_files", read(["example.txt", "credential-sample.txt"]));
  assert.equal(reply.files[0].text, "Bridge fixture 37\n");
  assert.equal(reply.files[1].text, "api_key=[REDACTED]\n");
  for (const path of ["../outside.txt", "example.txt:ads", "hardlink.txt", "EXAMPLE.TXT", "missing.txt", "C:/outside.txt", "COM1", ".git/config", "x\\y"]) {
    await rejected(client, "read_project_files", read([path]));
  }
  await rejected(client, "start_task", { ...read(["example.txt"]), projectId: "read-only", prompt: "Edit" });
  await rejected(client, "start_task", { ...read(["example.txt"]), prompt: "Edit", args: ["--dangerously-bypass-approvals-and-sandbox"] });
  await rejected(client, "start_task", { ...read(["example.txt"]), taskId: "881c85d5-326b-4d82-8b35-b22bb5de88d1" });
});

test("source readers report missing allowed files without disclosing denied paths", async t => {
  const {client}=await fixture(t,"");
  const workspace=await call(client,"create_workspace",{projectId:"demo",files:["example.txt"]});
  const input={projectId:"demo",path:"empty.txt"};
  for (const context of [{},{workspaceId:workspace.workspaceId}]) {
    const result=await client.callTool({name:"read_file_content",arguments:{...input,...context}});
    assert.equal(result.isError,true);
    assert.equal(result.structuredContent?.code,"FILE_NOT_FOUND");
    assert.equal(result.structuredContent?.stage,"source_read");
    assert.match(result.content[0].text,/empty\.txt/);
  }
  const denied=await client.callTool({name:"read_file_content",arguments:{...input,path:"unauthorized.txt"}});
  assert.equal(denied.isError,true);
  assert.equal(denied.structuredContent?.code,"BRIDGE_REQUEST_REJECTED");
  assert.equal((await call(client,"read_file_content",{...input,path:"example.txt"})).text,"Bridge fixture 37\n");
});

test("credential policy preserves source expressions and reports real credentials without values", async (t) => {
  const { client, config, project } = await fixture(t, fixtureCli ?? "");
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].trustedDeveloper = true;
  policy.projects[0].workflow = { branch: "main" };
  await writeFile(config, JSON.stringify(policy));
  const code = [
    "const secret = decode(fields[1]);",
    "const privateKey = await crypto.subtle.generateKey(algorithm, false, usages);",
    "const password = process.env.ROOM_PASSWORD;",
    "const token = /^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?/.exec(text.slice(at))?.[0];",
    "const headers = { Authorization: 'Bearer ' + token, accessToken: current.token };",
    "type Credentials = { secret: Uint8Array; apiKey: string };",
    "const credentials = { password: 'synthetic-test-password', secret: 'fixture-secret' };",
    "const signature = await crypto.subtle.sign(algorithm, privateKey, data);",
  ].join("\n") + "\n";
  const java = "String secret = saved.getString(\"secret\", null);\nbyte[] secret = encoded == null ? randomBytes(24) : decode(encoded);\n";
  await writeFile(join(project, "crypto-fixture.ts"), code);
  await writeFile(join(project, "CryptoFixture.java"), java);
  const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Bridge Credential Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "crypto-fixture.ts", "CryptoFixture.java");
  git("commit", "-m", "Synthetic credential policy");
  const positive = await call(client, "read_project_files", { projectId: "demo", files: ["crypto-fixture.ts", "CryptoFixture.java"] });
  assert.deepEqual(positive.files.map(({ text }) => text), [code, java]);
  const { workspaceId } = await call(client, "create_workspace", { projectId: "demo", files: ["crypto-fixture.ts", "CryptoFixture.java"] });
  const patch = await call(client, "prepare_patch", { workspaceId, baseRevision: 0, description: "Change crypto expressions",
    reason: "Synthetic policy regression", changes: [{ path: "crypto-fixture.ts", content: code.replace("fields[1]", "fields[2]") },
      { path: "CryptoFixture.java", content: java.replace("randomBytes(24)", "randomBytes(32)") }] });
  await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  assert.equal(await readFile(join(project, "crypto-fixture.ts"), "utf8"), code);
  assert.equal((await call(client, "read_file_range", { projectId: "demo", workspaceId, path: "CryptoFixture.java",
    startLine: 1, endLine: 2 })).lines[1].text, java.split("\n")[1].replace("randomBytes(24)", "randomBytes(32)"));
  const { checksum } = await call(client, "get_workspace_diff", { workspaceId });
  const head = git("rev-parse", "HEAD");
  const transfer = await call(client, "apply_workspace_to_project", { workspaceId, baseRevision: 1, checksum,
    description: "Synthetic policy transfer", expectedHead: head, previewOnly: false });
  assert.equal(transfer.status, "applied");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(await readFile(join(project, "crypto-fixture.ts"), "utf8"), code.replace("fields[1]", "fields[2]"));
  const password = ["bramble", "orbit", "79"].join("-");
  const fixtures = [
    ["unsafe.ts", "const password = \"" + password + "\";\n", "credential_literal"],
    ["typed.ts", "const accountPassword: string = \"" + password + "\";\n", "credential_literal"],
    ["multiline.ts", "const password: string =\n  \"" + password + "\";\n", "credential_literal"],
    ["credentials-sample.json", '{"client_secret":"' + password + '"}\n', "credential_literal"],
    ["yaml-test.yml", "password: |\n  " + password + "\nsetting: 1\n", "credential_literal"],
    ["plain.yml", "password: " + password + " trailing-component\n", "credential_literal"],
    ["pem-demo.txt", ["-----BEGIN PRIVATE", " KEY-----\n", password, "\n-----END PRIVATE", " KEY-----\n"].join(""), "private_key_block"],
    ["http-demo.ts", 'const url = "https://login:' + password + '@example.invalid";\n', "credential_url"],
    ["token-demo.ts", "const unrelated = \"ghp_" + "ABCDEFGHIJKLMNOPQRST\";\n", "provider_token"],
  ];
  for (const [path, content, rule] of fixtures) {
    if (path === "credentials-sample.json") {
      policy.projects[0].files.push(path);
      await writeFile(config, JSON.stringify(policy));
    }
    await writeFile(join(project, path), content);
    const result = await call(client, "read_project_files", { projectId: "demo", files: [path] });
    assert.ok(!result.files[0].text.includes(password), path);
    assert.ok(!result.files[0].text.includes("trailing-component"), path);
    assert.equal(result.files[0].diagnostics[0].rule, rule);
    const rejected = await client.callTool({ name: "create_workspace", arguments: { projectId: "demo", files: [path] } });
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.diagnostic.rule, rule);
    assert.equal(rejected.structuredContent.diagnostic.path, path);
    assert.ok(rejected.structuredContent.diagnostic.column >= 1);
    assert.doesNotMatch(JSON.stringify(rejected), /bramble-orbit-79|ABCDEFGHIJKLMNOPQRST/);
  }
  const rejectedPatch = await client.callTool({ name: "prepare_patch", arguments: { workspaceId, baseRevision: 1,
    description: "Try a credential", reason: "Synthetic policy regression",
    changes: [{ path: "crypto-fixture.ts", content: code + "const password = '" + password + "';\n" }] } });
  assert.equal(rejectedPatch.isError, true);
  assert.equal(rejectedPatch.structuredContent.diagnostic.line, 9);
  assert.ok(!JSON.stringify(rejectedPatch).includes(password));
  const mockFile = "membership.test.ts";
  const mock = "const result = { secret: 'private' };\nexpect(response.authorization).toBe('Bearer test-token');\n";
  await writeFile(join(project, mockFile), mock);
  assert.equal((await call(client, "read_project_files", { projectId: "demo", files: [mockFile] })).files[0].text, mock);
  const protectedInput = { projectId: "demo", files: ["unsafe.ts"] };
  const blocked = await client.callTool({ name: "create_workspace", arguments: protectedInput });
  const finding = blocked.structuredContent.diagnostic;
  assert.equal(finding.confidence, "review");
  assert.match(finding.findingId, /^[a-f0-9]{64}$/);
  policy.projects[0].reviewedContent = { "unsafe.ts": [finding.findingId], "token-demo.ts": [finding.findingId] };
  await writeFile(config, JSON.stringify(policy));
  assert.equal((await call(client, "read_project_files", protectedInput)).files[0].text, fixtures[0][1]);
  await call(client, "create_workspace", protectedInput);
  await writeFile(join(project, "unsafe.ts"), fixtures[0][1] + "// The file content changed.\n");
  const stale = await client.callTool({ name: "create_workspace", arguments: protectedInput });
  assert.equal(stale.isError, true);
  assert.notEqual(stale.structuredContent.diagnostic.findingId, finding.findingId);
  await rejected(client, "create_workspace", { projectId: "demo", files: ["token-demo.ts"] });
  await mkdir(join(project, ".github", "workflows"), { recursive: true });
  const workflow = "permissions:\n  id-token: write\nenv:\n  GH_TOKEN: ${{ github.token }}\n";
  await writeFile(join(project, ".github", "workflows", "ci.yml"), workflow);
  const ci = await call(client, "read_project_files", { projectId: "demo", files: [".github/workflows/ci.yml"] });
  assert.equal(ci.files[0].text, workflow);
  for (const [path, bytes, expected] of [["oversized.ts", Buffer.alloc(128 * 1024 + 1, 65), "file_too_large"],
    ["invalid.ts", Buffer.from([0xc3, 0x28]), "invalid_utf8"], ["binary.ts", Buffer.from([65, 0]), "binary_file"]]) {
    await writeFile(join(project, path), bytes);
    const result = await client.callTool({ name: "create_workspace", arguments: { projectId: "demo", files: [path] } });
    assert.equal(result.structuredContent.diagnostic.code, expected);
  }
});

test("automatic Codex authorization survives reconnect and permits cancellation", { skip: !fixtureCli }, async (t) => {
  const { client, state, config } = await fixture(t, fixtureCli);
  const { taskId, approved, approvalRequired } = await call(client, "start_task", { projectId: "demo", files: ["example.txt"], prompt: "Sleep" });
  assert.equal(approved, false);
  assert.equal(approvalRequired, false);
  const another = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config });
  t.after(() => another.close());
  const status = await call(another, "get_task_status", { taskId });
  assert.equal(status.state, "running", taskDiagnostic(status));
  assert.equal(status.authorizationEvidence.authorization, "local_project_policy");
  assert.match(status.authorizationEvidence.specChecksum, /^[a-f0-9]{64}$/);
  assert.equal((await call(another, "cancel_task", { taskId })).state, "cancelling");
  const stopped = await completed(client, taskId);
  assert.equal(stopped.state, "cancelled", taskDiagnostic(stopped));
});

test("scoped tree, document search and live Git exclude private data", async (t) => {
  const { client, project, config } = await fixture(t, "");
  for (const dir of ["docs", "docs/archive", "web/src", "web/tests", "web/src/node_modules"]) {
    await mkdir(join(project, dir), { recursive: true });
  }
  await writeFile(join(project, "docs/guide.md"), "# Skill test\nScopes are bounded.\n");
  await writeFile(join(project, "docs/archive/old.md"), "# Private archive\n");
  await writeFile(join(project, "web/src/main.ts"), "export const value = 1;\n");
  await writeFile(join(project, "web/src/.env.local"), "secret=keep-out\n");
  await writeFile(join(project, "web/src/node_modules/helper.ts"), "keep-out\n");
  await writeFile(join(project, "web/tests/main.test.ts"), "assert value;\n");
  const loaded = JSON.parse(await readFile(config, "utf8"));
  loaded.projects[0].readRoots = ["docs", "web/src", "web/tests"];
  await writeFile(config, JSON.stringify(loaded));
  const tree = await call(client, "list_project_tree", { projectId: "demo" });
  assert.equal(tree.files.find(({ path }) => path === "web/tests/main.test.ts").kind, "test");
  assert.equal(tree.files.find(({ path }) => path === "web/src/main.ts").kind, "implementation");
  assert.ok(tree.files.every(({ path }) => !/archive|node_modules|\.env/.test(path)));
  assert.equal((await call(client, "search_project_docs", { projectId: "demo", query: "bounded" })).hits[0].path, "docs/guide.md");
  await rejected(client, "read_project_files", { projectId: "demo", files: ["docs/archive/old.md"] });
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const gitCall = (...args) => execFileSync(git, args, { cwd: project, stdio: "pipe" });
  gitCall("init", "-b", "bridge-test");
  gitCall("add", "--", "web/src/main.ts");
  await writeFile(join(project, "web/src/main.ts"), "export const value = 2;\n");
  const status = await call(client, "get_project_git_status", { projectId: "demo" });
  assert.equal(status.branch, "bridge-test");
  assert.ok(status.changes.some(({ path }) => path === "web/src/main.ts"));
  assert.ok(status.changes.every(({ path }) => !/archive|node_modules|\.env/.test(path)));
  const diff = await call(client, "get_project_git_diff", { projectId: "demo", files: ["web/src/main.ts"] });
  assert.match(diff.patch, /\+export const value = 2/);
  await rejected(client, "get_project_git_diff", { projectId: "demo", files: ["web/src/.env.local"] });
});

test("policy-authorized fixture makes a real patch in the working copy and resumes its session", { skip: !fixtureCli }, async (t) => {
  const { client, state, project } = await fixture(t, fixtureCli);
  const started = await call(client, "ask_codex", { projectId: "demo", files: ["example.txt"], prompt: "Inspect" });
  const ask = await completed(client, started.taskId);
  assert.equal(ask.state, "completed", JSON.stringify(ask));
  assert.equal(ask.result.answer, "Fixture answer");
  assert.equal(ask.result.runtime.model, "fixture-model");
  assert.equal((await call(client, "get_task_usage", { taskId: started.taskId })).usage.task.total, 25);

  const edit = await call(client, "start_task", { projectId: "demo", files: ["example.txt"], prompt: "Write:42" });
  assert.equal(edit.authorization, "local_project_policy");
  assert.equal(edit.approved, false);
  const result = await completed(client, edit.taskId);
  assert.equal(result.state, "completed", taskDiagnostic(result));
  const { review } = await call(client, "get_diff", { taskId: edit.taskId });
  assert.equal(review.applicable, true, JSON.stringify(review));
  assert.match(review.patch, /\+Bridge fixture 42/);
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  execFileSync(git, ["apply", "--check", "-p2", "-"], { cwd: project, input: review.patch });
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");

  const next = await call(client, "send_feedback", { taskId: edit.taskId, prompt: "Write:55" });
  assert.equal(next.parentTaskId, edit.taskId);
  assert.equal(next.authorization, "local_project_policy");
  const continuation = await completed(client, next.taskId);
  assert.equal(continuation.state, "completed", JSON.stringify(continuation));
  assert.equal(result.result.sessionId, continuation.result.sessionId);
  const usage = await call(client, "get_session_usage", { sessionId: result.result.sessionId });
  assert.equal(usage.reportedThreadTotal.total, 50);
  assert.equal(usage.observedTurns[0].usage.total, 25);
  assert.match((await call(client, "get_diff", { taskId: next.taskId })).review.patch, /\+Bridge fixture 55/);
  assert.equal((await call(client, "get_diff", { taskId: edit.taskId })).review.patch, review.patch);
});

test("profiles keep parallel auth, task history, usage and project permissions separate", { skip: !fixtureCli }, async (t) => {
  const { client, config, state } = await fixture(t, fixtureCli);
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.defaultProfile = "ivan";
  policy.codexProfiles = {
    sonya: { ...binding("sonya"), enabled: true, readProjects: ["demo", "read-only"], editProjects: ["demo"] },
    ivan: { ...binding("ivan"), enabled: true, readProjects: ["demo"], editProjects: [] },
  };
  await writeFile(config, JSON.stringify(policy));
  const home = join(state, "codex-profiles", "ivan");
  await mkdir(home, { recursive: true });
  assert.equal((await call(client, "get_codex_profile_status", { profileId: "ivan" })).status, "login_required");
  assert.equal((await call(client, "get_codex_profile_status", { profileId: "sonya" })).authenticated, true);
  const input = { projectId: "demo", files: ["example.txt"], prompt: "Inspect" };
  const unauthed = await call(client, "ask_codex", input);
  assert.equal((await completed(client, unauthed.taskId)).result.error, "CODEX_LOGIN_REQUIRED");
  await writeFile(join(home, "auth.json"), "ivan-fixture@example.invalid");
  assert.equal((await call(client, "list_codex_profiles")).defaultProfile, "ivan");
  await rejected(client, "start_task", { ...input, profileId: "ivan" });
  await rejected(client, "ask_codex", { ...input, projectId: "read-only", profileId: "ivan" });
  await rejected(client, "ask_codex", { ...input, profileId: "invalid" });
  await rejected(client, "ask_codex", { ...input, codexHome: home });
  const [a,b] = await Promise.all([
    call(client, "ask_codex", { ...input, contextMode: "inline", prompt: "Test profile ownership" }),
    call(client, "ask_codex", { ...input, profileId: "sonya", prompt: "Test profile ownership" }),
  ]);
  assert.equal(a.profileId, "ivan");
  assert.equal(b.profileId, "sonya");
  const [ar,br] = await Promise.all([completed(client, a.taskId), completed(client, b.taskId)]);
  assert.equal(ar.state, "completed");
  assert.equal(br.state, "completed");
  assert.equal(ar.result.runtime.model, "fixture-model");
  assert.equal(br.result.runtime.model, "fixture-model");
  assert.equal(ar.result.answer, "ivan:inline");
  assert.equal(br.result.answer, "sonya:agent");
  assert.notEqual(ar.result.sessionId, br.result.sessionId);
  assert.equal((await call(client, "get_session_usage", { profileId: "ivan", sessionId: br.result.sessionId })).availability, "unavailable");
  await rejected(client, "send_feedback", { taskId: b.taskId, prompt: "Inspect", profileId: "ivan" });
  const follow = await call(client, "send_feedback", { taskId: b.taskId, prompt: "Test profile ownership" });
  assert.equal(follow.profileId, "sonya");
  const continued = await completed(client, follow.taskId);
  assert.equal(continued.result.sessionId, br.result.sessionId);
  assert.equal(continued.result.answer, "sonya:agent");
  assert.equal((await call(client, "get_codex_profile_usage", { profileId: "ivan" })).tokens.total, 25);
  assert.equal((await call(client, "get_codex_profile_usage", { profileId: "sonya" })).tokens.total, 50);
  const ownerSession = "01a185ab-aee8-7012-9070-1d91e197948c";
  policy.projects[0].sessions = [{ id: ownerSession, label: "Legacy protected session", readHistory: true, allowFork: true }];
  await writeFile(config, JSON.stringify(policy));
  assert.deepEqual((await call(client, "list_sessions", { projectId: "demo" })).sessions, []);
  await rejected(client, "get_session_history", { projectId: "demo", sessionId: ownerSession, profileId: "ivan" });
  await rejected(client, "attach_session", { projectId: "demo", sessionId: ownerSession, profileId: "ivan" });
  policy.codexProfiles.ivan.enabled = false;
  await writeFile(config, JSON.stringify(policy));
  await rejected(client, "ask_codex", input);
});

test("official account identity and quota are scoped to a fresh profile process", { skip: !fixtureCli }, async (t) => {
  const { client, config, scratch, state } = await fixture(t, fixtureCli, {
    OPENAI_API_KEY: ["ambient", "fixture"].join("-"), CODEX_API_KEY: ["ambient", "fixture"].join("-"), CODEX_SQLITE_HOME: "ambient-fixture",
    CODEX_HOME: "ambient-fixture",
  });
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.codexProfiles = { ...policy.codexProfiles, ivan: { ...binding("ivan"), enabled: true, readProjects: ["demo"], editProjects: [] } };
  await writeFile(config, JSON.stringify(policy));
  const sonyaHome = join(scratch, "codex-home");
  const ivanHome = join(state, "codex-profiles", "ivan");
  const auth = join(ivanHome, "auth.json");
  await mkdir(ivanHome, { recursive: true });
  const limits = (profileId) => call(client, "get_codex_account_limits", { profileId });
  assert.equal((await limits("ivan")).status, "unavailable");
  assert.deepEqual(await readdir(ivanHome), []);
  if (requireLinkEvidence(t, await fixtureHardlink(join(sonyaHome, "auth.json"), auth), "cross-profile credentials")) {
    assert.equal((await call(client, "get_codex_profile_status", { profileId: "ivan" })).status, "profile_home_unavailable");
    assert.equal((await limits("ivan")).status, "unavailable");
    await unlink(auth);
  }

  await writeFile(auth, "ivan-fixture@example.invalid");
  const [sonya, ivan] = await Promise.all([limits("sonya"), limits("ivan")]);
  assert.match(ivan.accountFingerprint, /^acct_[a-f0-9]{32}$/);
  assert.notEqual(ivan.accountFingerprint, sonya.accountFingerprint);
  assert.equal(sonya.buckets[0].primary.usedPercent, 61);
  assert.equal(ivan.buckets[0].primary.usedPercent, 100);
  assert.equal(ivan.bridgeCache, false);
  const processIds = async (home) => (await readdir(home)).flatMap((name) =>
    /^app-server-(\d+)-.*\.fixture$/.exec(name)?.slice(1) ?? []);
  const [sonyaPids, ivanPids] = await Promise.all([processIds(sonyaHome), processIds(ivanHome)]);
  assert.equal(sonyaPids.length, 1);
  assert.equal(ivanPids.length, 1);
  assert.notEqual(sonyaPids[0], ivanPids[0]);
  const secondClient = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config,
    CODEX_BRIDGE_CLI: fixtureCli, CODEX_BRIDGE_SONYA_HOME: sonyaHome });
  t.after(() => secondClient.close());
  const runtime = await call(secondClient, "get_runtime_info", { profileId: "ivan" });
  assert.equal(runtime.accountFingerprint, ivan.accountFingerprint);
  assert.equal(runtime.identityVerified, true);
  assert.doesNotMatch(JSON.stringify({ runtime, sonya, ivan }), /example\.invalid|private-token-fixture|ambient-fixture/);
  await writeFile(auth, " SONYA-fixture@example.invalid ");
  const mismatch = await limits("ivan");
  assert.equal(mismatch.accountFingerprint, sonya.accountFingerprint);
  assert.equal(mismatch.status, "unavailable");
  assert.equal(mismatch.identityStatus, "account_mismatch");
  assert.equal(mismatch.identityVerified, false);
  const duplicate = await call(client, "list_codex_profiles");
  assert.deepEqual(duplicate.profiles.find(profile => profile.profileId === "ivan").matchingProfiles, ["sonya"]);
  const refused = await call(client, "ask_codex", { projectId: "demo", profileId: "ivan", files: ["example.txt"], prompt: "Blocked account fixture" });
  const blocked = await completed(client, refused.taskId);
  assert.equal(blocked.result.error, "CODEX_ACCOUNT_MISMATCH");
  assert.equal(blocked.sessionId, null);
  await writeFile(auth, "renewed-fixture@example.invalid");
  const renewed = await limits("ivan");
  assert.notEqual(renewed.accountFingerprint, ivan.accountFingerprint);
  assert.equal(renewed.status, "unavailable");
  policy.codexProfiles.ivan.expectedAccountFingerprint = renewed.accountFingerprint;
  await writeFile(config, JSON.stringify(policy));
  const accepted = await limits("ivan");
  assert.equal(accepted.identityVerified, true);
  assert.equal(accepted.buckets[0].primary.usedPercent, 37);
  assert.equal((await limits("sonya")).accountFingerprint, sonya.accountFingerprint);
  assert.ok((await processIds(ivanHome)).length >= 5);
});

test("model settings, inline context, quota and telemetry are profile scoped", { skip: !fixtureCli }, async (t) => {
  const {client, state, config} = await fixture(t, fixtureCli);
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.codexProfiles = {
    sonya: { ...binding("sonya"), enabled: true, readProjects: ["demo"], editProjects: ["demo"],
      defaultModel: "fixture-model", defaultReasoningEffort: "low", allowedModels: ["fixture-model"], allowedReasoningEfforts: ["low", "medium"] },
    ivan: { ...binding("ivan"), enabled: true, readProjects: ["demo"], editProjects: [], defaultModel: "ivan-model", defaultReasoningEffort: "high" },
  };
  await writeFile(config, JSON.stringify(policy));
  const home = join(state, "codex-profiles", "ivan");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "auth.json"), "ivan-fixture@example.invalid");
  const sonya = await call(client, "list_codex_models", { profileId: "sonya" });
  const ivan = await call(client, "list_codex_models", { profileId: "ivan" });
  assert.equal(sonya.models[1].model, "sonya-model");
  assert.equal(ivan.models[1].model, "ivan-model");
  const input = { projectId:"demo", files:["example.txt"], prompt:"Inspect", profileId:"sonya" };
  await rejected(client, "ask_codex", {...input, reasoningEffort:"high"});
  await rejected(client, "ask_codex", {...input, profileId:"ivan", model:"ivan-model", reasoningEffort:"low"});
  const a = await call(client, "ask_codex", {...input, contextMode: "inline", model:"fixture-model", reasoningEffort:"medium"});
  const first = await completed(client,a.taskId);
  assert.equal(first.result.answer,"Inline text received");
  assert.equal(first.requestedModel, "fixture-model");
  assert.equal(first.effectiveModel,"fixture-model");
  assert.equal(first.effectiveReasoningEffort,"medium");
  const b = await call(client, "send_feedback", {taskId:a.taskId,prompt:"Inspect"});
  const second = await completed(client,b.taskId);
  assert.equal(second.modelSource,"session");
  assert.equal(second.contextMode,"inline");
  assert.equal(second.effectiveReasoningEffort,"medium");
  assert.equal(second.result.answer,"Inline continued");
  assert.equal(second.result.usage.task.total,25);
  const limit = await call(client,"get_codex_account_limits",{profileId:"ivan"});
  assert.equal(limit.ordinaryUsageAllowed,false);
  assert.equal(limit.buckets[0].rateLimitReachedType,"rate_limit_reached");
  assert.ok(!JSON.stringify(limit).includes("private-token-fixture"));
  const refused = await call(client,"ask_codex",{...input,profileId:"ivan",prompt:"Test provider limit"});
  const failure = await completed(client,refused.taskId);
  assert.equal(failure.result.error,"CODEX_USAGE_OR_RATE_LIMIT_REPORTED");
  assert.equal(failure.profileId,"ivan");
  const mxc = await call(client, "ask_codex", { ...input, prompt: "Test MXC startup rejection" });
  const denied = await completed(client, mxc.taskId);
  assert.equal(denied.result.error, "CODEX_MXC_HOST_SYSTEM_DRIVE_MISSING");
  assert.match(denied.result.errorDetail, /SystemDrive/);
  assert.ok(!JSON.stringify(denied).includes("private-stderr-fixture"));
  const fixed = await call(client, "ask_codex", { ...input, prompt: "Test Windows environment" });
  assert.equal((await completed(client, fixed.taskId)).state, "completed");
  const rerouted = await call(client,"ask_codex",{...input,prompt:"Test reroute"});
  const switched = await completed(client,rerouted.taskId);
  assert.equal(switched.effectiveModel,"fixture-rerouted");
  assert.equal(switched.modelRerouted,true);
});

test("wait_for_task returns fresh status, completion, and cancels only the wait", { skip: !fixtureCli }, async (t) => {
  const { client } = await fixture(t, fixtureCli);
  const input = { projectId: "demo", files: ["example.txt"], prompt: "Sleep" };
  const task = await call(client, "ask_codex", input);
  const deferred = await call(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 40 });
  assert.equal(deferred.state, "running");
  assert.equal(deferred.waitTimedOut, true);
  const started = performance.now();
  const maxHold = call(client, "wait_for_task", { taskId: task.taskId });
  await delay(50);
  assert.equal((await call(client, "get_task_status", { taskId: task.taskId })).state, "running");
  const afterDeadline = await maxHold;
  const elapsed = performance.now() - started;
  assert.equal(afterDeadline.waitTimedOut, true);
  assert.ok(elapsed >= 14_500 && elapsed < 19_000, String(elapsed));
  await rejected(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 15_001 });
  const controller = new AbortController();
  const aborted = client.callTool({ name: "wait_for_task", arguments: { taskId: task.taskId, timeoutMs: 5000 } }, undefined, { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted);
  assert.equal((await call(client, "get_task_status", { taskId: task.taskId })).state, "running");
  const waiting = call(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 8000 });
  await call(client, "cancel_task", { taskId: task.taskId });
  const stopped = await waiting;
  assert.equal(stopped.state, "cancelled", taskDiagnostic(stopped));
  assert.equal(stopped.waitTimedOut, false);
  assert.equal((await call(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 0 })).result.error, "CANCEL_REQUESTED");
  const ordinary = await call(client, "ask_codex", { ...input, prompt: "Inspect" });
  const completed = await call(client, "wait_for_task", { taskId: ordinary.taskId, timeoutMs: 10000 });
  assert.equal(completed.state, "completed");
  assert.equal(completed.result.answer, "Fixture answer");
});

test("reports cancellation and timeout through stdio", { skip: !fixtureCli }, async (t) => {
  const { client } = await fixture(t, fixtureCli, { CODEX_BRIDGE_TIMEOUT_SECONDS: "2" });
  const input = { projectId: "demo", files: ["example.txt"], prompt: "Sleep" };
  const first = await call(client, "ask_codex", input);
  await call(client, "cancel_task", { taskId: first.taskId });
  assert.equal((await completed(client, first.taskId)).state, "cancelled");
  const next = await call(client, "ask_codex", input);
  const timed = await completed(client, next.taskId);
  assert.equal(timed.state, "timed_out", taskDiagnostic(timed));
});

test("a restarted Bridge finds an interrupted task and preserves previous results", { skip: !fixtureCli }, async (t) => {
  const { client, state, config } = await fixture(t, fixtureCli);
  const input = { projectId: "demo", files: ["example.txt"], prompt: "Inspect" };
  const finished = await call(client, "ask_codex", input);
  assert.equal((await completed(client, finished.taskId)).state, "completed");
  const running = await call(client, "ask_codex", { ...input, prompt: "Sleep" });
  assert.equal(running.state, "running");
  assert.ok(client.bridgePid);
  process.kill(client.bridgePid, "SIGKILL");
  await client.close();
  const next = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config, CODEX_BRIDGE_CLI: fixtureCli, CODEX_BRIDGE_SONYA_HOME: join(state, "..", "codex-home") });
  t.after(() => next.close());
  assert.equal((await completed(next, running.taskId)).state, "interrupted");
  assert.equal((await call(next, "get_task_result", { taskId: finished.taskId })).result.answer, "Fixture answer");
});

test("authenticated real Codex answers from an isolated fixture", {
  skip: (!process.env.CODEX_BRIDGE_REAL_E2E || !realCli) && "Optional capability: authenticated Codex answer", timeout: 120_000,
}, async (t) => {
  const { client, project } = await fixture(t, realCli, { CODEX_BRIDGE_TIMEOUT_SECONDS: "95" });
  const task = await call(client, "ask_codex", {
    projectId: "demo", files: ["example.txt"],
    prompt: "Read example.txt using your available tools. Reply only with the three words in the file.",
  });
  const result = await completed(client, task.taskId, 110_000);
  assert.equal(result.state, "completed", JSON.stringify(result));
  assert.equal(result.result.answer.trim(), "Bridge fixture 37");
  assert.ok(result.result.runtime.model);
  assert.ok(result.result.usage?.task?.input > 0);
  assert.ok(result.result.usage?.task?.output > 0);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");
});

test("authenticated real Codex edits and resumes a synthetic project", {
  skip: (!process.env.CODEX_BRIDGE_REAL_EDIT_E2E || !realCli) && "Optional capability: authenticated Codex edit", timeout: 240_000,
}, async (t) => {
  const { client, project, state } = await fixture(t, realCli, { CODEX_BRIDGE_TIMEOUT_SECONDS: "105" });
  const edit = await call(client, "start_task", {
    projectId: "demo", files: ["example.txt"],
    prompt: "Edit example.txt in the working copy. Replace 37 with 42, preserve the rest. Make the edit via your tools.",
  });
  for (const [taskId, value] of [[edit.taskId, 42]]) {
    const out = await completed(client, taskId, 115_000);
    assert.equal(out.state, "completed", JSON.stringify(out));
    const { review } = await call(client, "get_diff", { taskId });
    assert.match(review.patch, new RegExp("\\+Bridge fixture " + value), JSON.stringify(out));
  }
  const next = await call(client, "send_feedback", { taskId: edit.taskId, prompt: "Now replace 42 with 55 in the same file. Make the edit." });
  const out = await completed(client, next.taskId, 115_000);
  assert.equal(out.state, "completed", JSON.stringify(out));
  const previous = await call(client, "get_task_result", { taskId: edit.taskId });
  assert.equal(out.result.sessionId, previous.result.sessionId);
  assert.match((await call(client, "get_diff", { taskId: next.taskId })).review.patch, /\+Bridge fixture 55/);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");
});

test("authenticated App Server forks a shared completed turn without altering its source", {
  skip: (!process.env.CODEX_BRIDGE_REAL_FORK_E2E || !realCli) && "Optional capability: authenticated App Server fork", timeout: 240_000,
}, async (t) => {
  const { client, config, state } = await fixture(t, realCli, { CODEX_BRIDGE_TIMEOUT_SECONDS: "105" });
  const origin = await call(client, "ask_codex", { projectId: "demo", files: ["example.txt"],
    prompt: "Remember the passphrase ORANGE-KITE-619 for the next turn. Reply only with SAVED." });
  const saved = await completed(client, origin.taskId, 115_000);
  assert.equal(saved.state, "completed", JSON.stringify(saved));
  const sessionId = saved.result.sessionId;
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects.push({ id: "source-demo", label: "Approved source demo",
    root: join(state, "workspaces", origin.taskId, "work"),
    files: ["example.txt"], sessions: [{ id: sessionId, label: "Synthetic source", readHistory: true, allowFork: true }] });
  await writeFile(config, JSON.stringify(policy));
  const source = { projectId: "source-demo", sessionId };
  const listed = await call(client, "list_sessions", { projectId: source.projectId });
  assert.equal(listed.sessions[0].sessionId, sessionId);
  assert.equal((await call(client, "get_session_info", source)).sessionId, sessionId);
  const oldHistory = await call(client, "get_session_history", source);
  assert.ok(oldHistory.messages.some(({ text }) => text.includes("ORANGE-KITE-619")));
  const attached = await call(client, "attach_session", source);
  const { attachmentId } = attached;
  assert.equal((await call(client, "get_active_session", { projectId: source.projectId, attachmentId })).sourceSessionId, sessionId);
  const next = await call(client, "ask_codex", { projectId: source.projectId, attachmentId,
    files: ["example.txt"], prompt: "What passphrase did I tell you to remember? Reply with the passphrase only." });
  const fork = await completed(client, next.taskId, 115_000);
  assert.equal(fork.state, "completed", JSON.stringify(fork));
  assert.equal(fork.result.answer.trim(), "ORANGE-KITE-619");
  assert.notEqual(fork.result.sessionId, sessionId);
  assert.equal(fork.sourceTurnId, saved.result.turnId);
  assert.deepEqual(await call(client, "get_session_history", source), oldHistory);
  assert.equal((await call(client, "detach_session", { attachmentId })).detached, true);
  await rejected(client, "get_active_session", { projectId: source.projectId, attachmentId });
  t.diagnostic("Synthetic source thread " + sessionId + ", fork " + fork.result.sessionId);
});

test("bridge info reports an unavailable CLI without exposing its path or errors", async (t) => {
  const missingCli = fileURLToPath(new URL("./missing-codex-cli.exe", import.meta.url));
  const client = await connect({ CODEX_BRIDGE_CLI: missingCli });
  t.after(() => client.close());
  const result = await client.callTool({ name: "get_bridge_info" });
  const { toolSchemaSha256, ...info } = result.structuredContent;
  assert.match(toolSchemaSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(info, {
    bridgeVersion: manifest.version,
    codexCliAvailable: false,
  });
});

test("bridge info detects the installed Codex executable", {
  skip: !process.env.CODEX_BRIDGE_TEST_CLI && "Optional capability: installed Codex CLI",
}, async (t) => {
  const client = await connect({ CODEX_BRIDGE_CLI: process.env.CODEX_BRIDGE_TEST_CLI });
  t.after(() => client.close());
  const result = await client.callTool({ name: "get_bridge_info" });
  const { toolSchemaSha256, ...info } = result.structuredContent;
  assert.match(toolSchemaSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(info, {
    bridgeVersion: manifest.version,
    codexCliAvailable: true,
  });
});

test("direct workspace patch lifecycle is automatic, transactional and bounded", async (t) => {
  const { client, state, project, config, exportRoot, projectLink } = await fixture(t, fixtureCli ?? process.execPath);
  const projectId = "demo";
  await writeFile(join(project, "empty.txt"), "");
  const baseline = await call(client, "read_file_range", { projectId, path: "example.txt", startLine: 1, endLine: 100 });
  assert.equal(baseline.lines[0].text, "Bridge fixture 37");
  assert.equal(baseline.lineCount, 1);
  assert.equal((await call(client, "search_project_code", { projectId, query: "^Bridge fixture [0-9][0-9]$", regex: true })).hits.length, 1);
  await rejected(client, "search_project_code", { projectId, query: "(a+)+$", regex: true });
  await rejected(client, "read_file_range", { projectId, path: "../outside.txt", startLine: 1, endLine: 1 });
  await rejected(client, "read_file_range", { projectId, path: "C:/outside.txt", startLine: 1, endLine: 1 });
  await rejected(client, "create_workspace", { projectId: "read-only", files: ["example.txt"] });
  if (requireLinkEvidence(t, projectLink, "linked workspace input")) {
    await rejected(client, "create_workspace", { projectId, files: ["hardlink.txt"] });
  }
  await rejected(client, "create_workspace", { projectId, files: ["credential-sample.txt"] });

  const w = await call(client, "create_workspace", { projectId, files: ["example.txt", "new file.txt", "empty.txt"] });
  const ws = { workspaceId: w.workspaceId };
  const input = { ...ws, baseRevision: 0, description: "Change fixture", reason: "Exercise Bridge",
    changes: [{ path: "example.txt", content: "41\r\nsecond line" }, { path: "new file.txt", content: "new\n" }, { path: "empty.txt", content: null }] };
  await rejected(client, "prepare_patch", { ...input, changes: [{ path: "unselected.ts", content: "unsafe" }] });
  await rejected(client, "run_project_checks", { ...ws, checkId: "arbitrary-command" });
  await rejected(client, "run_project_checks", { ...ws, checkId: "typecheck", args: ["shell"] });
  assert.equal((await call(client, "run_project_checks", { ...ws, checkId: "typecheck" })).state, "requires_local_owner");

  const patch = await call(client, "prepare_patch", input);
  const competing = await call(client, "prepare_patch", { ...input, changes: [{ path: "example.txt", content: "42" }] });
  const apply = { patchId: patch.patchId, approvalHash: patch.approvalHash };
  const directDb = new DatabaseSync(join(state, "engineering.sqlite"), { timeout: 3000 });
  t.after(() => directDb.close());
  assert.equal(patch.status, "ready_to_apply");
  await rejected(client, "apply_patch", { ...apply, approvalHash: "0".repeat(64) });
  const ownerPolicy = JSON.parse(await readFile(config, "utf8"));
  ownerPolicy.projects[0].allowTasks = false;
  await writeFile(config, JSON.stringify(ownerPolicy));
  await rejected(client, "apply_patch", apply);
  ownerPolicy.projects[0].allowTasks = true;
  await writeFile(config, JSON.stringify(ownerPolicy));
  directDb.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON revisions WHEN NEW.revision > 0 BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await rejected(client, "apply_patch", apply);
  assert.equal((await call(client, "get_workspace_info", ws)).revision, 0);
  directDb.exec("DROP TRIGGER fixture_failure");
  const outcome = await call(client, "apply_patch", apply);
  assert.equal(outcome.revision, 1);
  assert.equal(outcome.authorization, "local_project_policy");
  assert.equal(directDb.prepare("SELECT approved FROM patches WHERE id=?").get(patch.patchId).approved, null);
  const historical = await call(client, "read_file_range", { ...ws, projectId, path: "example.txt", revision: 0, startLine: 1, endLine: 1 });
  assert.equal(historical.lines[0].text, "Bridge fixture 37");
  const audit = (await call(client, "get_workspace_info", ws)).audit;
  assert.ok(audit.some((event) => event.event === "patch_applied" && event.authorization === "local_project_policy"
    && event.reference === patch.patchId && event.checksum === patch.approvalHash));
  assert.deepEqual(outcome.files.map(({change}) => change), ["modified", "created", "deleted"]);
  await rejected(client, "apply_patch", apply);
  await rejected(client, "apply_patch", { patchId: competing.patchId, approvalHash: competing.approvalHash });
  assert.equal((await call(client, "get_file_info", { projectId, ...ws, path: "example.txt" })).changed, true);
  assert.equal((await call(client, "search_project_code", { projectId, ...ws, query: "second", extensions: ["txt"] })).hits[0].line, 2);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");
  const exported = await call(client, "prepare_workspace_export", ws);
  assert.ok(exported.exportable);
  const git = process.env.CODEX_BRIDGE_GIT ?? "git";
  const save = { revision: exported.revision, checksum: exported.checksum };
  await rejected(client, "prepare_workspace_export", { ...ws, save: { ...save, path: "../outside.patch" } });
  await rejected(client, "prepare_workspace_export", { ...ws, save: { ...save, checksum: "0".repeat(64) } });
  const saved = await call(client, "prepare_workspace_export", { ...ws, save });
  assert.equal(saved.status, "exported");
  const diskPatch = join(exportRoot, saved.file);
  assert.equal(await readFile(diskPatch, "utf8"), exported.patch);
  await rejected(client, "prepare_workspace_export", { ...ws, save });
  execFileSync(git, ["apply", "--check", diskPatch], { cwd: project });
  await writeFile(join(project, "example.txt"), "external edit\n");
  assert.deepEqual((await call(client, "prepare_workspace_export", ws)).conflicts, ["example.txt"]);
  const restarted = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config });
  t.after(() => restarted.close());
  assert.equal((await call(restarted, "get_workspace_status", ws)).revision, 1);
  await call(restarted, "close_workspace", { ...ws, baseRevision: 1 });
  await rejected(client, "prepare_patch", { ...input, baseRevision: 1 });
});

test("workspace export distinguishes absent baselines from files created in the checkout", async t => {
  const {client, project, config, exportRoot} = await fixture(t, "");
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].freedomMode = {};
  await writeFile(config, JSON.stringify(policy));
  const newPath = "src/new/module.ts";
  const preselected = "new file.txt";
  const moduleSource = "export const answer = 42;\n";
  const workspace = await call(client, "create_workspace", {projectId: "demo", files: ["example.txt", preselected]});
  const ws = {workspaceId: workspace.workspaceId};
  const patch = await call(client, "prepare_patch", {...ws, baseRevision: 0, description: "Add sources", reason: "Export regression",
    changes: [{path: newPath, content: moduleSource}, {path: preselected, content: "New source\n"}]});
  await call(client, "apply_patch", {patchId: patch.patchId, approvalHash: patch.approvalHash});

  const original = await call(client, "get_workspace_diff", ws);
  const initial = await call(client, "prepare_workspace_export", ws);
  assert.equal(initial.exportable, true);
  assert.deepEqual(initial.conflicts, []);
  assert.deepEqual(initial.files.map(file => file.change), ["created", "created"]);
  assert.equal(initial.revision, 1);
  assert.equal(initial.checksum, original.checksum);
  const save = {revision: initial.revision, checksum: initial.checksum};

  await mkdir(join(project, "src", "new"), {recursive: true});
  await writeFile(join(project, newPath), "");
  const conflicting = await call(client, "prepare_workspace_export", ws);
  assert.equal(conflicting.exportable, false);
  assert.deepEqual(conflicting.conflicts, [newPath]);
  assert.equal(conflicting.checksum, initial.checksum);
  await writeFile(join(project, newPath), moduleSource);
  assert.deepEqual((await call(client, "prepare_workspace_export", ws)).conflicts, [newPath]);
  await rejected(client, "prepare_workspace_export", {...ws, save});
  assert.deepEqual(await readdir(exportRoot), []);
  assert.equal((await call(client, "get_workspace_info", ws)).revision, 1);

  await unlink(join(project, newPath));
  assert.equal((await call(client, "prepare_workspace_export", ws)).exportable, true);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");
});

test("search resumes past the scan budget and the limit within a file", { timeout: 20_000 }, async (t) => {
  const { client, project, config } = await fixture(t, "");
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.projects[0].readRoots = ["src"];
  await writeFile(config, JSON.stringify(owner));
  const src = join(project, "src");
  await mkdir(src);
  for (let offset = 0; offset < 270; offset += 20) {
    await Promise.all(Array.from({ length: Math.min(20, 270 - offset) }, (_, index) =>
      writeFile(join(src, String(offset + index).padStart(3, "0") + ".txt"), "synthetic input\n".repeat(280))));
  }
  await writeFile(join(src, "match.txt"), "find my phrase\nfind my phrase again\n");
  const query = { projectId: "demo", under: "src", query: "find my phrase", limit: 1 };
  const first = await call(client, "search_project_code", query);
  assert.deepEqual(first.hits, []);
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  await rejected(client, "search_project_code", { ...query, query: "other", cursor: first.nextCursor });
  const next = await call(client, "search_project_code", { ...query, cursor: first.nextCursor });
  assert.deepEqual(next.hits.map(({ path, line }) => [path, line]), [["src/match.txt", 1]]);
  assert.ok(next.nextCursor);
  const last = await call(client, "search_project_code", { ...query, cursor: next.nextCursor });
  assert.deepEqual(last.hits.map(({ line }) => line), [2]);
  assert.equal(last.complete, true);
});

test("Android checks use a separate registered Docker image and gate instrumented tests", async (t) => {
  const { client, config } = await fixture(t, "");
  const owner = JSON.parse(await readFile(config, "utf8"));
  const project = owner.projects[0];
  const imageId = "sha256:" + "a".repeat(64);
  owner.buildRunner = { dockerExecutable: process.execPath };
  project.buildRunner = { imageId, inputs: ["example.txt"] };
  project.directEngineering.localChecks = ["android-debug-build", "android-unit-tests", "android-lint", "android-instrumented-tests"].map(id =>
    ({ id, recipe: id, instructions: "Android fixture recipe." }));
  await writeFile(config, JSON.stringify(owner));
  const registered = () => call(client, "list_project_checks", { projectId: "demo" });
  assert.deepEqual((await registered()).checks.map(check => check.backend), [null, null, null, null]);
  project.buildRunner.androidDocker = { imageId: "sha256:" + "b".repeat(64), inputs: [] };
  await writeFile(config, JSON.stringify(owner));
  assert.deepEqual((await registered()).checks.map(check => check.backend), ["docker", "docker", "docker", null]);
  project.buildRunner.androidDocker.instrumented = true;
  await writeFile(config, JSON.stringify(owner));
  assert.equal((await registered()).checks.at(-1).backend, "docker");
});

test("ordinary usage requires its own opt-in and pricing comparison uses existing evidence only", async (t) => {
  const { client } = await fixture(t, fixtureCli ?? process.execPath);
  const id = "01a22a4e-1dcc-7470-8b78-5637ee3087c4";
  await rejected(client, "get_session_token_usage", { projectId: "demo", sessionId: id, profileId: "sonya" });
  assert.deepEqual((await call(client, "list_recent_codex_sessions", { projectId: "demo", profileId: "sonya" })).sessions, []);
  await rejected(client, "compare_task_usage", { left: { taskId: id }, right: { taskId: id, profileId: "ivan" } });
  assert.deepEqual((await call(client, "get_usage_summary", { profileId: "sonya", days: 7 })).groups, []);
});

test("Codex handoff snapshots are separate and import requires an exact matching revision", { skip: !fixtureCli }, async (t) => {
  const { client, state, project } = await fixture(t, fixtureCli);
  const projectId = "demo", files = ["example.txt"];
  const { workspaceId } = await call(client, "create_workspace", { projectId, files });
  const patch = async (baseRevision, value) => call(client, "prepare_patch", {
    workspaceId, baseRevision, description: "Fixture edit", reason: "Test handoff",
    changes: [{ path: "example.txt", content: "Bridge fixture " + value + "\n" }],
  });
  const applyDirect = (proposal) => call(client, "apply_patch", { patchId: proposal.patchId, approvalHash: proposal.approvalHash });
  await applyDirect(await patch(0, 41));
  const input = { projectId, files, engineering: { workspaceId, baseRevision: 1 } };
  const question = await call(client, "ask_codex", { ...input, prompt: "Review independently." });
  assert.equal((await completed(client, question.taskId)).state, "completed");
  assert.equal(await readFile(join(state, "workspaces", question.taskId, "work", "example.txt"), "utf8"), "Bridge fixture 41\n");
  const edit = await call(client, "start_task", { ...input, prompt: "Write:42" });
  assert.equal(edit.authorization, "local_project_policy");
  assert.equal(edit.approved, false);
  const edited = await completed(client, edit.taskId);
  assert.equal(edited.state, "completed", taskDiagnostic(edited));
  const next = await call(client, "send_feedback", { taskId: edit.taskId, prompt: "Write:42" });
  assert.equal(next.authorization, "local_project_policy");
  assert.equal((await completed(client, next.taskId)).state, "completed");
  const imported = await call(client, "prepare_codex_import", { taskId: next.taskId });
  assert.match(imported.patch, /-Bridge fixture 41/);
  assert.match(imported.patch, /\+Bridge fixture 42/);
  await applyDirect(imported);
  const response = await call(client, "read_file_range", { projectId, workspaceId, path: files[0], startLine: 1, endLine: 1 });
  assert.equal(response.lines[0].text, "Bridge fixture 42");
  await rejected(client, "prepare_codex_import", { taskId: next.taskId });
  await rejected(client, "ask_codex", { ...input, prompt: "Stale review." });
  assert.equal(await readFile(join(project, files[0]), "utf8"), "Bridge fixture 37\n");
});

test("ordinary telemetry aggregates accumulated counters and compares a saved Standard reference", { skip: !fixtureCli }, async (t) => {
  const { client, scratch, project, config } = await fixture(t, fixtureCli);
  const sessionId = "00000000-1000-4000-8000-000000000001";
  const first = "00000000-1000-4000-8000-000000000002";
  const second = "00000000-1000-4000-8000-000000000003";
  const data = JSON.parse(await readFile(config, "utf8"));
  data.projects[0].sessions = [{ id: sessionId, label: "Synthetic", readUsageMetadata: true }];
  await writeFile(config, JSON.stringify(data));
  const directory = join(scratch, "codex-home", "sessions");
  await mkdir(directory, { recursive: true });
  const log = join(directory, "rollout-fixture-" + sessionId + ".jsonl");
  const record = (type, payload) => JSON.stringify({ timestamp: "2026-11-30T00:00:00Z", type, payload });
  const event = (type, data) => record("event_msg", { type, ...data });
  const turn = (turn_id, model) => record("turn_context", { turn_id, model, effort: "low", cwd: project });
  const tokens = (input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, cache_write_input_tokens) =>
    event("token_count", { info: { total_token_usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens,
      cache_write_input_tokens, total_tokens: input_tokens + output_tokens } } });
  const firstTotal = tokens(14711, 0, 5, 0, 0);
  const journal = [
    record("session_meta", { id: sessionId, cwd: project }), turn(first, "gpt-6.2-sol"), firstTotal, firstTotal,
    event("task_complete", { turn_id: first }), turn(second, "gpt-6.2-sol"),
    tokens(75898, 45568, 52, 4, 25), event("task_complete", { turn_id: second }),
  ].join("\n") + "\n";
  await writeFile(log, journal);
  const session = { projectId: "demo", profileId: "sonya", sessionId };
  const a = { ...session, turnId: first }, b = { ...session, turnId: second };
  const result = await call(client, "compare_task_usage", { left: a, right: b });
  assert.equal(result.left.estimatedCredits, 0.7368);
  assert.equal(result.right.estimatedCredits, 0.90662);
  assert.equal(result.right.tokens.reasoning, 4);
  assert.equal(result.right.cacheWriteInputTokens, 25);
  assert.equal(result.right.uncachedInputTokens, 15619);
  await rejected(client, "get_session_history", session);
  await rejected(client, "get_turn_usage", { ...b, profileId: "ivan" });
  await writeFile(log, journal.replace(turn(second, "gpt-6.2-sol"), turn(second, "unknown-model")));
  assert.equal((await call(client, "compare_task_usage", { left: a, right: b })).right.estimatedCreditsAvailability, "unavailable");
  await writeFile(log, journal.replace(firstTotal, "{malformed"));
  assert.equal((await call(client, "get_session_token_usage", session)).availability, "unavailable");
  await writeFile(log, Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.equal((await call(client, "get_session_token_usage", session)).availability, "unavailable");
});

test("project transfer, recovery and exact commit preserve independent work", async (t) => {
  const { client, project, config, state, exportRoot } = await fixture(t, "");
  const projectId = "demo", git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  await writeFile(join(project, "empty.txt"), "delete me\n");
  await writeFile(join(project, "other.txt"), "original\n");
  run("init", "-b", "main");
  run("config", "user.name", "Bridge Fixture");
  run("config", "user.email", "bridge-fixture@example.invalid");
  run("config", "core.autocrlf", "false");
  run("add", "--", "example.txt", "empty.txt", "other.txt");
  run("commit", "-m", "Fixture base");
  const head = run("rev-parse", "HEAD");
  const settings = JSON.parse(await readFile(config, "utf8"));
  settings.projects[0].workflow = { branch: "main" };
  settings.projects[0].buildArtifacts = ["out.apk"];
  await writeFile(config, JSON.stringify(settings));
  assert.equal((await call(client, "get_project_git_log", { projectId })).commits[0].oid, head);
  assert.equal((await call(client, "get_commit_info", { projectId, commitId: head })).commit.subject, "Fixture base");

  await writeFile(join(project, "out.apk"), Buffer.from([1, 0, 5, 10]));
  const { artifacts } = await call(client, "list_build_artifacts", { projectId });
  assert.equal(artifacts[0].bytes, 4);
  assert.equal(artifacts[0].sourceRevision, null);
  const exported = await call(client, "list_build_artifacts", { projectId, copy: { path: "out.apk", checksum: artifacts[0].checksum } });
  assert.deepEqual(await readFile(join(exportRoot, exported.artifacts[0].exportedFile)), Buffer.from([1, 0, 5, 10]));
  await rejected(client, "list_build_artifacts", { projectId, copy: { path: "credential-sample.txt", checksum: artifacts[0].checksum } });
  const check = await call(client, "run_project_checks", { projectId, checkId: "typecheck", expectedHead: head });
  assert.equal(check.automatedExecution, false);
  await rejected(client, "run_project_checks", { projectId, checkId: "typecheck", expectedHead: head, command: "cmd.exe" });

  async function editable() {
    const { workspaceId } = await call(client, "create_workspace", { projectId, files: ["example.txt", "new file.txt", "empty.txt"] });
    const proposal = await call(client, "prepare_patch", { workspaceId, baseRevision: 0, description: "Bridge fixture", reason: "Test transfer",
      changes: [{ path: "example.txt", content: "Bridge fixture 42\n" }, { path: "new file.txt", content: "new\n" }, { path: "empty.txt", content: null }] });
    const { revision } = await call(client, "apply_patch", { patchId: proposal.patchId, approvalHash: proposal.approvalHash });
    const { checksum } = await call(client, "get_workspace_diff", { workspaceId });
    return { workspaceId, baseRevision: revision, checksum, description: "Transfer fixture", expectedHead: head };
  }
  const transfer = await editable();
  const preview = await call(client, "apply_workspace_to_project", transfer);
  assert.equal(preview.status, "preview");
  assert.equal(preview.applicable, true);
  delete settings.projects[0].workflow;
  await writeFile(config, JSON.stringify(settings));
  assert.deepEqual((await call(client, "apply_workspace_to_project", transfer)).blockers, ["workflow_not_configured"]);
  await rejected(client, "apply_workspace_to_project", { ...transfer, previewOnly: false });
  settings.projects[0].workflow = { branch: "main" };
  await writeFile(config, JSON.stringify(settings));
  await rejected(client, "apply_workspace_to_project", { ...transfer, baseRevision: 0 });
  await rejected(client, "apply_workspace_to_project", { ...transfer, checksum: "0".repeat(64) });
  await writeFile(join(project, "example.txt"), "owner conflict\n");
  const blocked = await call(client, "apply_workspace_to_project", { ...transfer, previewOnly: false });
  assert.deepEqual(blocked.conflicts, ["example.txt"]);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "owner conflict\n");
  await writeFile(join(project, "example.txt"), "Bridge fixture 37\n");
  await writeFile(join(project, "other.txt"), "owner staged\n");
  run("add", "--", "other.txt");
  await writeFile(join(project, "other.txt"), "owner unstaged\n");

  const applied = await call(client, "apply_workspace_to_project", { ...transfer, previewOnly: false });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 42\n");
  assert.equal(await readFile(join(project, "new file.txt"), "utf8"), "new\n");
  await assert.rejects(() => readFile(join(project, "empty.txt")), { code: "ENOENT" });
  assert.equal(run("show", ":other.txt"), "owner staged");
  const { workspaceId: untransferred } = await call(client, "create_workspace", { projectId, files: ["example.txt"] });
  const age = new DatabaseSync(join(state, "engineering.sqlite"));
  try {
    age.prepare("UPDATE workspaces SET updated=? WHERE id IN (?,?)")
      .run(Date.now() - 8 * 86400_000, transfer.workspaceId, untransferred);
  } finally { age.close(); }
  const firstWorkspacePage = await call(client, "list_workspaces", { projectId, limit: 1 });
  assert.equal(firstWorkspacePage.workspaces[0].lifecycle, "stale_open");
  assert.equal(firstWorkspacePage.nextOffset, 1);
  const secondWorkspacePage = await call(client, "list_workspaces", { projectId, limit: 1, offset: firstWorkspacePage.nextOffset });
  assert.equal(secondWorkspacePage.workspaces[0].lifecycle, "archived");
  assert.equal((await call(client, "get_workspace_diff", { workspaceId: transfer.workspaceId })).checksum, transfer.checksum);
  const rollback = await call(client, "revert_project_operation", { operationId: applied.operationId, expectedHead: head });
  assert.equal(rollback.status, "reverted");
  assert.equal(await readFile(join(project, "empty.txt"), "utf8"), "delete me\n");
  await assert.rejects(() => readFile(join(project, "new file.txt")), { code: "ENOENT" });

  const partial = await call(client, "apply_workspace_to_project", { ...await editable(), previewOnly: false });
  const db = new DatabaseSync(join(state, "engineering.sqlite"));
  try {
    // Simulate a process interruption between path writes using the durable operation journal.
    db.prepare("UPDATE project_operations SET state='applying',pid=NULL WHERE id=?").run(partial.operationId);
    await writeFile(join(project, "example.txt"), "Bridge fixture 37\n");
  } finally { db.close(); }
  assert.equal((await call(client, "revert_project_operation", { operationId: partial.operationId, expectedHead: head })).status, "reverted");
  assert.equal(run("show", ":other.txt"), "owner staged");

  const transferAgain = await editable();
  run("switch", "-c", "another");
  const wrong = await call(client, "apply_workspace_to_project", { ...transferAgain, previewOnly: false });
  assert.deepEqual(wrong.blockers, ["branch_not_authorized"]);
  run("switch", "main");
  const next = await call(client, "apply_workspace_to_project", { ...transferAgain, previewOnly: false });
  const committed = await call(client, "create_project_commit", { operationId: next.operationId, expectedHead: head, message: "Fixture only" });
  assert.equal(committed.status, "committed", JSON.stringify(committed));
  assert.deepEqual(run("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split(/\r?\n/).sort(),
    ["empty.txt", "example.txt", "new file.txt"]);
  assert.equal(run("diff", "--cached", "--name-only"), "other.txt");
  assert.equal(run("show", ":other.txt"), "owner staged");
  assert.equal(await readFile(join(project, "other.txt"), "utf8"), "owner unstaged\n");
  await rejected(client, "push_project_changes", { operationId: next.operationId, expectedHead: committed.commitId, confirmPush: true });
  await rejected(client, "push_project_changes", { operationId: next.operationId, expectedHead: committed.commitId, remote: "arbitrary" });
});

test("isolated check protocol records outcomes, logs, stale inputs, artifacts and restart history",
  { skip: !process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE, timeout: 60_000 }, async (t) => {
  const engine = process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE;
  const { client, project, config, state, exportRoot } = await fixture(t, "", { BRIDGE_FIXTURE_SECRET: ["should", "not", "reach", "engine"].join("-") });
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  run("init", "-b", "main");
  run("config", "user.name", "Bridge Fixture");
  run("config", "user.email", "bridge-fixture@example.invalid");
  run("add", "example.txt");
  run("commit", "-m", "Test check base");
  const expectedHead = run("rev-parse", "HEAD"), projectId = "demo";
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.buildRunner = { dockerExecutable: engine };
  owner.projects[0].buildRunner = { imageId: "sha256:" + "a".repeat(64), inputs: ["example.txt"] };
  owner.projects[0].directEngineering.localChecks = [
    { id: "web-build", recipe: "web-build", instructions: "Fixture build", timeoutSeconds: 8 },
    { id: "bad-types", recipe: "typecheck", instructions: "Fixture compile", timeoutSeconds: 8 },
    { id: "sleep", recipe: "unit-tests", instructions: "Fixture sleep", timeoutSeconds: 8 },
    { id: "timeout", recipe: "unit-tests", instructions: "Fixture timeout", timeoutSeconds: 1 },
  ];
  await writeFile(config, JSON.stringify(owner));

  async function wait(checkRunId, states, peer = client, stage) {
    for (let index = 0; index < 90; index++) {
      const snapshot = await call(peer, "get_check_status", { checkRunId });
      if (states.includes(snapshot.status) && (!stage || snapshot.stage === stage)) return snapshot;
      await delay(80);
    }
    assert.fail("Build did not reach the expected state " + states);
  }
  const start = (checkId) => call(client, "run_project_checks", { projectId, expectedHead, checkId });
  const terminal = ["completed", "failed", "cancelled", "timed_out", "unavailable"];
  await rejected(client, "run_project_checks", { projectId, expectedHead, checkId: "outside" });
  await rejected(client, "run_project_checks", { projectId, expectedHead, checkId: "web-build", script: "Evil.ps1" });
  await rejected(client, "run_project_checks", { projectId, expectedHead: "0".repeat(40), checkId: "web-build" });

  const dockerConfig = join(state, "build-checks", "docker-config");
  await mkdir(dockerConfig, { recursive: true });
  const coldMarker = join(dockerConfig, "fixture-cold-engine");
  await writeFile(coldMarker, "fail the first Docker info probe");
  const { checkRunId } = await start("web-build");
  await wait(checkRunId, ["running"], client, "executing");
  await assert.rejects(() => readFile(coldMarker), { code: "ENOENT" });
  const queued = await start("bad-types");
  assert.equal(queued.status, "queued");
  assert.equal(queued.stage, "waiting_for_executor");
  let live;
  for (let attempt = 0; attempt < 12; attempt++) {
    live = await call(client, "get_check_logs", { checkRunId });
    if (live.text.includes("artifact ready")) break;
    await delay(55);
  }
  assert.match(live.text, /artifact ready/);
  assert.equal(live.live, true);
  await writeFile(join(project, "example.txt"), "External edit\n");
  const peer = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config });
  t.after(() => peer.close());
  const output = await call(peer, "wait_for_check", { checkRunId, timeoutMs: 8000 });
  assert.equal(output.status, "completed");
  assert.equal(output.waitTimedOut, false);
  assert.equal(output.sourceChanged, true);
  assert.equal(output.exitCode, 0);
  assert.equal(output.testCounts.pass, 2);
  assert.match(output.checkedSourceHash, /^[a-f0-9]{64}$/);
  assert.match(output.stdout, /api_key=\[REDACTED\]/);
  assert.equal(output.containerCleanupConfirmed, true);
  assert.equal((await wait(queued.checkRunId, terminal)).status, "failed");
  const page = await call(client, "get_check_logs", { checkRunId, limit: 8 });
  assert.equal(page.text, "artifact");
  assert.equal(page.nextOffset, 8);
  const { artifacts: [artifact] } = await call(client, "list_build_artifacts", { projectId, checkRunId });
  assert.equal(artifact.sourceHash, output.checkedSourceHash);
  const { exportedFile } = await call(client, "list_build_artifacts", { projectId, checkRunId, copy: { path: artifact.name, checksum: artifact.checksum } });
  assert.equal((await readFile(join(exportRoot, exportedFile))).length, 4);
  const { workspaceId } = await call(client, "create_workspace", { projectId, files: ["example.txt"] });
  const changes = [{ path: "example.txt", content: "Workspace build version\n" }];
  const proposal = await call(client, "prepare_patch", { workspaceId, baseRevision: 0, changes, description: "Build snapshot", reason: "Verify workspace locks" });
  const apply = { patchId: proposal.patchId, approvalHash: proposal.approvalHash };
  const built = await call(client, "run_project_checks", { workspaceId, revision: 0, checkId: "web-build" });
  await wait(built.checkRunId, ["running"]);
  await rejected(client, "apply_patch", apply);
  assert.equal((await wait(built.checkRunId, terminal)).status, "completed");
  const receipt = await call(client, "prepare_workspace_export", { workspaceId });
  assert.equal(receipt.checkEvidence[0].checkRunId, built.checkRunId);
  assert.ok((await call(client, "get_check_results", { checkRunId: built.checkRunId })).timingsMs.copying_snapshot >= 0);
  assert.equal((await call(client, "apply_patch", apply)).revision, 1);
  assert.deepEqual((await call(client, "prepare_workspace_export", { workspaceId })).checkEvidence, []);
  const bad = await start("bad-types");
  assert.equal((await wait(bad.checkRunId, terminal)).status, "failed");
  assert.match((await call(client, "get_check_results", { checkRunId: bad.checkRunId })).diagnosticErrors[0], /TS9999/);

  const sleeping = await start("sleep");
  await wait(sleeping.checkRunId, ["running"]);
  assert.equal((await call(client, "wait_for_check", { checkRunId: sleeping.checkRunId, timeoutMs: 50 })).waitTimedOut, true);
  const pendingWait = call(client, "wait_for_check", { checkRunId: sleeping.checkRunId, timeoutMs: 8000 });
  assert.equal((await call(client, "cancel_check", { checkRunId: sleeping.checkRunId })).cancellationRequested, true);
  const cancelled = await pendingWait;
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.waitTimedOut, false);
  const timeout = await start("timeout");
  assert.equal((await wait(timeout.checkRunId, terminal)).status, "timed_out");

  owner.buildRunner.dockerParallelism = 2;
  await writeFile(config, JSON.stringify(owner));
  const held = await start("sleep");
  await wait(held.checkRunId, ["running"], client, "executing");
  const alongside = await start("bad-types");
  assert.equal((await wait(alongside.checkRunId, terminal)).status, "failed");
  assert.equal((await call(client, "get_check_status", { checkRunId: held.checkRunId })).status, "running");
  await call(client, "cancel_check", { checkRunId: held.checkRunId });
  assert.equal((await wait(held.checkRunId, terminal)).status, "cancelled");
  owner.buildRunner.dockerParallelism = 1;

  owner.projects[0].readRoots = ["docs", "web/e2e"];
  owner.projects[0].buildRunner.workspaceSourceRoots = ["web/e2e"];
  await writeFile(config, JSON.stringify(owner));
  await mkdir(join(project, "docs"));
  await mkdir(join(project, "web", "e2e"), { recursive: true });
  const doc = "docs/guide.md", added = "web/e2e/centered-group.spec.ts";
  const baseDoc = "Original documentation\n", addedSource = "export const test = true;\n";
  await writeFile(join(project, doc), baseDoc);
  const addedWorkspace = await call(client, "create_workspace", { projectId, files: [doc, added] });
  async function editSources(baseRevision, changes) {
    const patch = await call(client, "prepare_patch", { workspaceId: addedWorkspace.workspaceId, baseRevision, changes,
      description: "Verify workspace-only test inputs", reason: "Exercise the build manifest boundary" });
    await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  }
  async function checkSources(revision) {
    const run = await call(client, "run_project_checks", { workspaceId: addedWorkspace.workspaceId, revision, checkId: "web-build" });
    await wait(run.checkRunId, terminal);
    return call(client, "get_check_results", { checkRunId: run.checkRunId });
  }
  await editSources(0, [{ path: doc, content: "Changed documentation\n" }, { path: added, content: addedSource }]);
  assert.match((await checkSources(1)).reason, /registered build input manifest: docs\/guide\.md$/);
  owner.projects[0].freedomMode = {};
  await writeFile(config, JSON.stringify(owner));
  const mixed = await checkSources(1);
  assert.equal(mixed.status, "completed", mixed.reason);
  assert.deepEqual(mixed.excludedWorkspaceChanges, [doc]);
  delete owner.projects[0].freedomMode;
  await writeFile(config, JSON.stringify(owner));
  await editSources(1, [{ path: doc, content: baseDoc }]);
  await writeFile(join(project, added), "An independent local edit\n");
  assert.match((await checkSources(2)).reason, /already exists in the project: web\/e2e\/centered-group\.spec\.ts$/);
  await unlink(join(project, added));
  const workspaceBuild = await checkSources(2);
  assert.equal(workspaceBuild.status, "completed", workspaceBuild.reason);
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  assert.equal(workspaceBuild.checkedSourceHash, sha(JSON.stringify([
    ["example.txt", sha(await readFile(join(project, "example.txt")))], [added, sha(addedSource)],
  ])));
  assert.equal(await readFile(join(project, doc), "utf8"), baseDoc);
  await assert.rejects(() => readFile(join(project, added)), { code: "ENOENT" });

  owner.projects[0].trustedDeveloper = true;
  await writeFile(config, JSON.stringify(owner));
  const local = "web/e2e/independent.spec.ts";
  const localSource = "export const test = false;\n";
  await writeFile(join(project, local), localSource);
  const discovered = await checkSources(2);
  assert.equal(discovered.status, "completed", discovered.reason);
  assert.equal(discovered.fingerprintScope, "registered_and_dynamic_inputs");
  assert.equal(discovered.checkedSourceHash, sha(JSON.stringify([
    ["example.txt", sha(await readFile(join(project, "example.txt")))], [added, sha(addedSource)], [local, sha(localSource)],
  ])));
  assert.equal((await call(client, "prepare_workspace_export", { workspaceId: addedWorkspace.workspaceId })).checkEvidence[0].checkRunId, discovered.checkRunId);
  await writeFile(join(project, local), localSource + "export const changed = true;\n");
  assert.deepEqual((await call(client, "prepare_workspace_export", { workspaceId: addedWorkspace.workspaceId })).checkEvidence, []);

  owner.projects[0].directEngineering.checkProfiles = {
    quick: [{ checkId: "bad-types" }, { checkId: "web-build", after: ["bad-types"] }],
    cycle: [{ checkId: "bad-types", after: ["web-build"] }, { checkId: "web-build", after: ["bad-types"] }],
  };
  await writeFile(config, JSON.stringify(owner));
  await rejected(client, "run_check_profile", { profileId: "cycle", projectId, expectedHead });
  const batch = await call(client, "run_check_profile", { profileId: "quick", projectId, expectedHead });
  assert.equal(batch.totalChecks, 2);
  assert.equal(batch.checks[1].status, "queued");
  const legacy = new DatabaseSync(join(state, "engineering.sqlite"), { readOnly: true });
  try {
    assert.equal(legacy.prepare("SELECT count(*) AS count FROM check_runs WHERE id=? AND state='queued'").get(batch.checks[1].checkRunId).count, 0,
      "RC15 scheduling SQL must never see a newly queued profile dependent");
  } finally { legacy.close(); }
  assert.equal((await wait(batch.checks[1].checkRunId, terminal)).status, "unavailable");
  const aggregate = await call(client, "get_check_profile_status", { profileRunId: batch.profileRunId });
  assert.equal(aggregate.completedChecks, 2);
  assert.equal(aggregate.status, "failed");

  await client.close();
  const restarted = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config });
  t.after(() => restarted.close());
  assert.equal((await call(restarted, "get_check_results", { checkRunId })).status, "completed");
  assert.ok((await call(restarted, "list_project_checks", { projectId })).recentRuns.some((run) => run.checkRunId === discovered.checkRunId));
});

test("owner can save and restore an approved text archive without changing Git", { timeout: 30_000 }, async (t) => {
  const { client, config, project, state, exportRoot } = await fixture(t, "");
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  const local = (...args) => JSON.parse(execFileSync(process.execPath, [entryPoint, ...args],
    { env: { ...process.env, CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config }, encoding: "utf8", stdio: "pipe" }));
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.projects[0].trustedDeveloper = true;
  owner.projects[0].archivedPaths = ["sample/old"];
  owner.projects[0].files.push("sample/old/ignore.txt");
  await writeFile(config, JSON.stringify(owner));
  await mkdir(join(project, "sample", "old"), { recursive: true });
  const text = "\ufeffsample exact bytes\r\nnext\n";
  await writeFile(join(project, "sample", "new.txt"), text);
  await writeFile(join(project, "sample", "old", "ignore.txt"), "historic text\n");
  run("init", "-b", "main");
  run("config", "user.name", "Bridge Fixture");
  run("config", "user.email", "bridge@example.invalid");
  run("add", "example.txt");
  run("commit", "-m", "Fixture base");
  const expectedHead = run("rev-parse", "HEAD");
  const before = run("status", "--porcelain", "--untracked-files=all");
  const input = { projectId: "demo", expectedHead, paths: ["sample"] };
  const stale = await call(client, "preview_project_archive", input);
  assert.deepEqual(stale.files.map(file => file.path), ["sample/new.txt"]);
  assert.equal(stale.excludedFiles, 1);
  assert.ok(!(await call(client, "get_project_context", { projectId: "demo" })).files.includes("sample/old/ignore.txt"));
  await rejected(client, "read_project_files", { projectId: "demo", files: ["sample/old/ignore.txt"] });
  await writeFile(join(project, "sample", "new.txt"), "owner edit\n");
  assert.throws(() => local("save-project-archive", stale.archiveId, stale.checksum));
  await writeFile(join(project, "sample", "new.txt"), text);
  const plan = await call(client, "preview_project_archive", input);
  const saved = local("save-project-archive", plan.archiveId, plan.checksum);
  assert.equal(saved.verifiedFiles, 1);
  const restored = local("restore-project-archive", plan.archiveId, saved.archiveSha256);
  assert.equal(await readFile(join(exportRoot, restored.destination, "sample", "new.txt"), "utf8"), text);
  assert.equal(run("status", "--porcelain", "--untracked-files=all"), before);
  assert.equal(run("rev-parse", "HEAD"), expectedHead);
});

test("Trusted Developer applies and recovers structural operations over MCP under current owner policy",
  { timeout: 90_000 }, async (t) => {
    const { client, config, project, state } = await fixture(t, "");
    const git = process.env.CODEX_BRIDGE_GIT || "git";
    const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
    const local = (...args) => JSON.parse(execFileSync(process.execPath, [entryPoint, ...args],
      { env: { ...process.env, CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config }, encoding: "utf8", stdio: "pipe" }));
    const projectId = "demo", sha = value => createHash("sha256").update(value).digest("hex");
    const binary = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 0, 1]);
    const owner = JSON.parse(await readFile(config, "utf8"));
    owner.projects[0].trustedDeveloper = true;
    owner.projects[0].workflow = { branch: "main" };
    owner.projects[0].binaryResources = ["asset.png", "copy.png", "moved.png"];
    owner.projects[0].workflowWriteFiles = [".github/workflows/ci.yml"];
    owner.projects[0].structuralTextFiles = ["historic/BackupCodec.kt", "renamed/BackupCodec.kt"];
    owner.projects[0].files.push(".github/workflows/ci.yml");
    await writeFile(config, JSON.stringify(owner));
    await mkdir(join(project, "historic", "empty"), { recursive: true });
    await mkdir(join(project, ".github", "workflows"), { recursive: true });
    await writeFile(join(project, "historic", "tracked.kt"), "val version = 1\n");
    await writeFile(join(project, "historic", "BackupCodec.kt"), "class BackupCodec\n");
    await writeFile(join(project, "asset.png"), binary);
    const workflow = ".github/workflows/ci.yml";
    const workflowOld = "name: old fixture\n";
    await writeFile(join(project, workflow), workflowOld);
    run("init", "-b", "main");
    run("config", "core.autocrlf", "false");
    run("config", "user.name", "Bridge Fixture");
    run("config", "user.email", "bridge@example.invalid");
    run("add", "historic", "example.txt", workflow);
    run("commit", "-m", "Fixture base");
    const expectedHead = run("rev-parse", "HEAD");
    await writeFile(join(project, "example.txt"), "preserve staged bytes\n");
    await writeFile(join(project, "historic", "tracked.kt"), "val version = 7\n");
    run("add", "example.txt", "historic/tracked.kt");
    await writeFile(join(project, "example.txt"), "preserve unstaged bytes\n");
    await writeFile(join(project, "historic", "tracked.kt"), "val version = 2\r\n");
    await writeFile(join(project, "historic", "extra.kt"), "val extra = true\n");
    const originalIndex = sha(await readFile(join(project, ".git", "index")));
    const archive = await call(client, "preview_project_archive", { projectId, expectedHead, paths: ["historic", "asset.png"], gitBranch: true });
    const initial = await call(client, "get_project_archive_status", { archiveId: archive.archiveId });
    assert.equal(initial.state, "ready");
    const receipt = { archiveId: archive.archiveId, checksum: archive.checksum, expectedHead };
    await rejected(client, "apply_project_archive", { ...receipt, expectedHead: "0".repeat(40) });
    await rejected(client, "apply_project_archive", { ...receipt, checksum: "0".repeat(64) });
    owner.projects[0].trustedDeveloper = false;
    await writeFile(config, JSON.stringify(owner));
    await rejected(client, "apply_project_archive", receipt);
    owner.projects[0].trustedDeveloper = true;
    await writeFile(config, JSON.stringify(owner));
    const saved = await call(client, "apply_project_archive", receipt);
    const status = await call(client, "get_project_archive_status", { archiveId: archive.archiveId });
    assert.equal(status.state, "saved");
    assert.equal(status.branchVerified, true);
    assert.equal(status.restorable, true);
    assert.equal(status.verifiedFiles, 4);
    assert.ok(status.events.some(event => event.action === "save" && event.state === "completed" && event.authorization === "local_project_policy"));
    const restoreReceipt = { ...receipt, archiveSha256: saved.archiveSha256 };
    await rejected(client, "restore_project_archive", { ...restoreReceipt, archiveSha256: "0".repeat(64) });
    const copied = await call(client, "restore_project_archive", restoreReceipt);
    assert.deepEqual(await readFile(join(owner.workspaceExportDirectory, copied.destination, "asset.png")), binary);
    assert.deepEqual(await call(client, "restore_project_archive", restoreReceipt), copied);
    assert.equal(run("show", ":historic/tracked.kt"), "val version = 7");
    assert.equal(run("rev-parse", saved.archiveBranch + "^"), expectedHead);
    assert.deepEqual(execFileSync(git, ["show", saved.archiveBranch + ":historic/tracked.kt"], { cwd: project, stdio: "pipe" }), Buffer.from("val version = 2\r\n"));
    assert.equal(run("show", saved.archiveBranch + ":historic/BackupCodec.kt"), "class BackupCodec");
    assert.equal(run("show", saved.archiveBranch + ":historic/extra.kt"), "val extra = true");
    assert.deepEqual(execFileSync(git, ["show", saved.archiveBranch + ":asset.png"], { cwd: project, stdio: "pipe" }), binary);
    assert.equal(run("branch", "--show-current"), "main");
    const preview = operation => call(client, "preview_structural_operation", { projectId, expectedHead, operation });
    const operationReceipt = ({ operationId, checksum }) => ({ operationId, checksum, expectedHead });
    const apply = operation => call(client, "apply_structural_operation", operationReceipt(operation));
    const restore = operation => call(client, "recover_structural_operation", operationReceipt(operation));
    const check = operation => call(client, "get_structural_operation", { operationId: operation.operationId });
    await rejected(client, "preview_structural_operation", { projectId, expectedHead: "0".repeat(40),
      operation: { kind: "copy_binary", source: "asset.png", destination: "copy.png" } });
    const copy = await preview({ kind: "copy_binary", source: "asset.png", destination: "copy.png" });
    assert.equal(copy.state, "ready");
    await rejected(client, "apply_structural_operation", { ...operationReceipt(copy), expectedHead: "0".repeat(40) });
    await rejected(client, "apply_structural_operation", { ...operationReceipt(copy), checksum: "0".repeat(64) });
    const allBinaryPaths = owner.projects[0].binaryResources;
    owner.projects[0].binaryResources = ["asset.png"];
    await writeFile(config, JSON.stringify(owner));
    await rejected(client, "apply_structural_operation", operationReceipt(copy));
    owner.projects[0].binaryResources = allBinaryPaths;
    await writeFile(config, JSON.stringify(owner));
    await writeFile(join(project, "asset.png"), Buffer.concat([binary, Buffer.from([2])]));
    await rejected(client, "apply_structural_operation", operationReceipt(copy));
    await writeFile(join(project, "asset.png"), binary);
    await writeFile(join(project, "copy.png"), "conflicting owner file");
    await rejected(client, "apply_structural_operation", operationReceipt(copy));
    assert.equal(await readFile(join(project, "copy.png"), "utf8"), "conflicting owner file");
    await unlink(join(project, "copy.png"));
    assert.equal((await apply(copy)).state, "applied");
    assert.ok((await check(copy)).events.some(event => event.state === "applied" && event.authorization === "local_project_policy"));
    await rejected(client, "apply_structural_operation", operationReceipt(copy));
    assert.deepEqual(await readFile(join(project, "copy.png")), binary);
    assert.equal((await restore(copy)).state, "restored");
    await assert.rejects(() => readFile(join(project, "copy.png")), { code: "ENOENT" });
    const move = await preview({ kind: "move_binary", source: "asset.png", destination: "moved.png" });
    assert.equal((await apply(move)).state, "applied");
    await assert.rejects(() => readFile(join(project, "asset.png")), { code: "ENOENT" });
    await writeFile(join(project, "moved.png"), "newer owner bytes");
    assert.equal((await restore(move)).state, "recovery_required");
    assert.equal(await readFile(join(project, "moved.png"), "utf8"), "newer owner bytes");
    await writeFile(join(project, "moved.png"), binary);
    assert.equal((await restore(move)).state, "restored");
    assert.deepEqual(await readFile(join(project, "asset.png")), binary);
    if (process.platform === "win32") {
      const evidence = { archiveId: archive.archiveId, archiveSha256: saved.archiveSha256 };
      await writeFile(join(project, "historic", "local-unarchived.txt"), "must survive");
      await assert.rejects(() => preview({ kind: "remove_tree", source: "historic", ...evidence }));
      await unlink(join(project, "historic", "local-unarchived.txt"));
      const moved = await preview({ kind: "rename_tree", source: "historic", destination: "renamed", ...evidence });
      assert.equal((await apply(moved)).state, "applied");
      assert.equal(await readFile(join(project, "renamed", "tracked.kt"), "utf8"), "val version = 2\r\n");
      assert.equal((await restore(moved)).state, "restored");
      const removed = await preview({ kind: "remove_tree", source: "historic", ...evidence });
      assert.equal((await apply(removed)).state, "applied");
      await assert.rejects(() => readdir(join(project, "historic")), { code: "ENOENT" });
      const journal = new DatabaseSync(join(state, "engineering.sqlite"));
      try { journal.prepare("UPDATE structural_operations SET state='applying',pid=NULL WHERE id=?").run(removed.operationId); }
      finally { journal.close(); }
      assert.equal((await check(removed)).state, "recovery_required");
      assert.equal((await restore(removed)).state, "restored");
      assert.deepEqual(await readdir(join(project, "historic", "empty")), []);
    }
    await rejected(client, "create_workspace", { projectId, files: [workflow] });
    const workflowPlan = await preview({ kind: "write_workflow", path: workflow, expectedSha256: sha(workflowOld), content: "name: new fixture\n" });
    assert.equal((await apply(workflowPlan)).state, "applied");
    assert.equal(await readFile(join(project, workflow), "utf8"), "name: new fixture\n");
    owner.projects[0].workflowWriteFiles = [];
    await writeFile(config, JSON.stringify(owner));
    await rejected(client, "recover_structural_operation", operationReceipt(workflowPlan));
    assert.equal(await readFile(join(project, workflow), "utf8"), "name: new fixture\n");
    owner.projects[0].workflowWriteFiles = [workflow];
    await writeFile(config, JSON.stringify(owner));
    const restoredWorkflow = await restore(workflowPlan);
    assert.equal(restoredWorkflow.state, "restored", JSON.stringify(restoredWorkflow.result));
    assert.equal(await readFile(join(project, workflow), "utf8"), workflowOld);
    const policy = await preview({ kind: "update_project_policy", archivedPaths: ["historic"], localChecks: [
      { id: "local-types", recipe: "typecheck", instructions: "TypeScript fixture" },
    ] });
    assert.equal(policy.state, "requires_local_owner");
    await rejected(client, "apply_structural_operation", operationReceipt(policy));
    const escalate = await preview({ kind: "update_project_policy", workflowWriteFiles: [workflow, ".github/workflows/release.yml"] });
    await rejected(client, "apply_structural_operation", operationReceipt(escalate));
    assert.equal(local("apply-structural-operation", policy.operationId, policy.checksum).state, "applied");
    assert.equal((await call(client, "list_project_checks", { projectId })).checks[0].checkId, "local-types");
    await rejected(client, "read_project_files", { projectId, files: ["historic/tracked.kt"] });
    await rejected(client, "recover_structural_operation", operationReceipt(policy));
    assert.equal(local("recover-structural-operation", policy.operationId, policy.checksum).state, "restored");
    assert.equal(sha(await readFile(join(project, ".git", "index"))), originalIndex);
    assert.equal(run("rev-parse", "HEAD"), expectedHead);
    assert.equal(run("show", ":example.txt"), "preserve staged bytes");
    assert.equal(await readFile(join(project, "example.txt"), "utf8"), "preserve unstaged bytes\n");
  });

test("large workspace transfer preserves byte hashes across one operation and rollback", { timeout: 35_000 }, async (t) => {
  const { client, config, project } = await fixture(t, "");
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  const files = Array.from({ length: 9 }, (_, i) => "bulk-" + i + ".txt");
  const original = "original source line\r\n".repeat(650);
  const updated = "rewritten source line\r\n".repeat(650);
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.projects[0].files.push(...files);
  owner.projects[0].workflow = { branch: "main" };
  await writeFile(config, JSON.stringify(owner));
  for (const path of files) await writeFile(join(project, path), original);
  run("init", "-b", "main");
  run("config", "core.autocrlf", "false");
  run("config", "user.name", "Bridge Fixture");
  run("config", "user.email", "bridge@example.invalid");
  run("add", "--", ...files, "example.txt");
  run("commit", "-m", "Fixture base");
  const expectedHead = run("rev-parse", "HEAD");
  const { workspaceId } = await call(client, "create_workspace", { projectId: "demo", files });
  for (let baseRevision = 0; baseRevision < files.length; baseRevision++) {
    const change = await call(client, "prepare_patch", { workspaceId, baseRevision, description: "Bulk fixture",
      reason: "Test separate patch display and transfer limits", changes: [{ path: files[baseRevision], content: updated }] });
    await call(client, "apply_patch", { patchId: change.patchId, approvalHash: change.approvalHash });
  }
  const { checksum } = await call(client, "get_workspace_diff", { workspaceId });
  const transfer = { workspaceId, baseRevision: files.length, checksum, expectedHead, description: "Transfer nine files" };
  const preview = await call(client, "apply_workspace_to_project", transfer);
  assert.equal(preview.applicable, true);
  assert.equal(preview.diffTruncated, true);
  assert.equal(preview.files.length, files.length);
  assert.ok(preview.patchBytes > 96 * 1024);
  const applied = await call(client, "apply_workspace_to_project", { ...transfer, previewOnly: false });
  assert.equal(applied.status, "applied");
  for (const path of files) assert.equal(await readFile(join(project, path), "utf8"), updated);
  assert.equal((await call(client, "revert_project_operation", { operationId: applied.operationId, expectedHead })).status, "reverted");
  for (const path of files) assert.equal(await readFile(join(project, path), "utf8"), original);
});

test("transfer keeps exact mixed endings, BOM and EOF and reconciles legacy Git normalization", async (t) => {
  const { client, project, config, state } = await fixture(t, "");
  const git = process.env.CODEX_BRIDGE_GIT || "git";
  const run = (...args) => execFileSync(git, args, { cwd: project, encoding: "utf8" }).trim();
  const path = "example.txt", projectId = "demo";
  const base = "\ufeffzero\r\nalpha\nbeta\r\nlast";
  const edited = base.replace("beta", "changed");
  await writeFile(join(project, path), base);
  await writeFile(join(project, ".gitattributes"), "* text=auto\n");
  run("init", "-b", "main");
  run("config", "user.name", "Bridge Fixture");
  run("config", "user.email", "bridge-fixture@example.invalid");
  run("config", "core.autocrlf", "true");
  run("add", "--", path, ".gitattributes");
  run("commit", "-m", "Fixture base");
  const head = run("rev-parse", "HEAD");
  const settings = JSON.parse(await readFile(config, "utf8"));
  settings.projects[0].workflow = { branch: "main" };
  settings.projects[0].readOnlyFiles = [".gitattributes"];
  await writeFile(config, JSON.stringify(settings));
  const read = await call(client, "read_project_files", { projectId, files: [path, ".gitattributes", ".git/config"] });
  assert.deepEqual(read.files.map(({ path }) => path), ["example.txt", ".gitattributes"]);
  assert.equal(read.errors[0].path, ".git/config");
  const protectedWorkspace = await call(client, "create_workspace", { projectId, files: [".gitattributes"] });
  const [protectedFile] = protectedWorkspace.files;
  assert.equal(protectedFile.path, ".gitattributes");
  assert.equal(protectedFile.readOnly, true);
  await rejected(client, "prepare_text_edits", { workspaceId: protectedWorkspace.workspaceId, baseRevision: 0,
    description: "Protected attributes", reason: "Read-only policy test", edits: [{ path: ".gitattributes",
      expectedHash: protectedFile.hash, replacements: [{ find: "text=auto", replace: "-text" }] }] });
  const { workspaceId } = await call(client, "create_workspace", { projectId, files: [path] });
  const file = await call(client, "get_file_info", { projectId, workspaceId, path });
  const patch = await call(client, "prepare_text_edits", { workspaceId, baseRevision: 0, description: "Patch", reason: "EOL test",
    edits: [{ path, expectedHash: file.hash, replacements: [{ find: "beta", replace: "changed" }] }] });
  await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  const { checksum } = await call(client, "get_workspace_diff", { workspaceId });
  const applied = await call(client, "apply_workspace_to_project", { workspaceId, baseRevision: 1, checksum,
    expectedHead: head, description: "Physical transfer", previewOnly: false });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(await readFile(join(project, path), "utf8"), edited);

  const db = new DatabaseSync(join(state, "engineering.sqlite"));
  try { db.prepare("UPDATE project_operations SET state='recovery_required' WHERE id=?").run(applied.operationId); }
  finally { db.close(); }
  const converted = edited.replace(/\r?\n/g, "\r\n");
  await writeFile(join(project, path), converted);
  const recovery = await call(client, "inspect_project_operation", { operationId: applied.operationId });
  assert.equal(recovery.files[0].state, "edited_eol_only");
  const args = { operationId: applied.operationId, expectedHead: head, checksum: recovery.checksum, action: "confirm" };
  assert.equal((await call(client, "recover_project_operation", args)).status, "preview");
  assert.equal((await call(client, "recover_project_operation", { ...args, previewOnly: false })).status, "applied");
  assert.equal(await readFile(join(project, path), "utf8"), converted);
  await rejected(client, "recover_project_operation", { ...args, previewOnly: false });
  assert.equal((await call(client, "revert_project_operation", { operationId: applied.operationId, expectedHead: head })).status, "reverted");
  assert.equal(await readFile(join(project, path), "utf8"), base);
});

test("image probe returns a valid synthetic PNG with no text or metadata blocks", async (t) => {
  const client = await connect();
  t.after(() => client.close());
  const result = await client.callTool({ name: "probe_mcp_image", arguments: {} });
  assert.equal(result.isError ?? false, false);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.content.length, 1);
  const [image] = result.content;
  assert.equal(image.type, "image");
  assert.equal(image.mimeType, "image/png");
  const png = Buffer.from(image.data, "base64");
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const { crc32, inflateSync } = await import("node:zlib");
  const chunks = [];
  let pixels;
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const name = png.toString("ascii", offset + 4, offset + 8);
    assert.equal(png.readUInt32BE(offset + 8 + length), crc32(png.subarray(offset + 4, offset + 8 + length)));
    if (name === "IDAT") pixels = inflateSync(png.subarray(offset + 8, offset + 8 + length));
    chunks.push(name);
    offset += length + 12;
  }
  assert.deepEqual(chunks, ["IHDR", "IDAT", "IEND"]);
  assert.equal(pixels.length, (png.readUInt32BE(16) + 1) * png.readUInt32BE(20));
  assert.ok(pixels.includes(16));
});

test("visual preview refuses an absent executor, unrelated recipes and browser code", async (t) => {
  const { client, config } = await fixture(t, "");
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].directEngineering.localChecks.push({
    id: "visual-preview", recipe: "visual-preview", instructions: "Requires an isolated browser image.",
  });
  await writeFile(config, JSON.stringify(policy));
  const { workspaceId } = await call(client, "create_workspace", { projectId: "demo", files: ["example.txt"] });
  const start = { workspaceId, revision: 0, checkId: "visual-preview",
    preview: { device: "mobile", fixture: "blank", actions: [{ kind: "inspect" }] } };
  await rejected(client, "run_project_checks", { workspaceId, revision: 0, checkId: start.checkId });
  await rejected(client, "start_browser_preview", { ...start, checkId: "typecheck" });
  await rejected(client, "start_browser_preview", { ...start, revision: 1 });
  await rejected(client, "start_browser_preview", { ...start, preview: { ...start.preview, url: "https://example.invalid/" } });
  await rejected(client, "start_browser_preview", { ...start, preview: { ...start.preview, actions: [{ kind: "evaluate", javascript: "1" }] } });
  const unavailable = await call(client, "start_browser_preview", start);
  assert.equal(unavailable.automatedExecution, false);
  await rejected(client, "get_preview_image", { checkRunId: unavailable.checkRunId, name: "preview-1.png" });
});


test("checkout actions bind the preview to exact tracked changes and preserve unrelated staged work", { timeout: 35_000 }, async (t) => {
  const { client, project, config } = await fixture(t, "");
  const executable = process.env.CODEX_BRIDGE_GIT || "git";
  const git = (...args) => execFileSync(executable, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Bridge Test");
  git("config", "user.email", "bridge@example.invalid");
  await writeFile(join(project, "other.txt"), "original\n");
  git("add", "example.txt", "other.txt");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.projects[0].workflow = { branch: "main", pushRemote: { name: "origin", httpsUrl: "https://example.invalid/fixture.git" } };
  owner.projects[0].files.push("other.txt");
  await writeFile(config, JSON.stringify(owner));
  git("remote", "add", "origin", owner.projects[0].workflow.pushRemote.httpsUrl);
  git("switch", "-c", "fixture-incoming");
  await writeFile(join(project, "example.txt"), "incoming\n");
  git("commit", "-am", "Incoming");
  const tracking = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", tracking);
  git("switch", "main");
  // The pre-existing fixture's secrets and linked control files are ignored by Git,
  // but a visible untracked edit must prevent fast-forwarding.
  const exclude = join(project, ".git", "info", "exclude");
  await mkdir(dirname(exclude), { recursive: true });
  await writeFile(exclude, "/credential-sample.txt\n/hardlink.txt\n");
  const pull = { projectId: "demo", action: { kind: "pull", expectedHead: base, expectedTrackingHead: tracking } };
  await writeFile(join(project, "new file.txt"), "untracked\n");
  await rejected(client, "preview_git_action", pull);
  await unlink(join(project, "new file.txt"));
  await rejected(client, "preview_git_action", { ...pull, action: { ...pull.action, expectedTrackingHead: base } });
  const p = await call(client, "preview_git_action", pull);
  assert.equal(git("rev-parse", "HEAD"), base);
  await rejected(client, "apply_git_action", { actionId: p.actionId, checksum: "0".repeat(64) });
  assert.equal((await call(client, "apply_git_action", { actionId: p.actionId, checksum: p.checksum })).head, tracking);
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "incoming\n");
  await rejected(client, "apply_git_action", { actionId: p.actionId, checksum: p.checksum });

  await writeFile(join(project, "other.txt"), "unrelated staged\n");
  git("add", "other.txt");
  await writeFile(join(project, "other.txt"), "unrelated unstaged\n");
  await writeFile(join(project, "example.txt"), "chosen\n");
  const request = { projectId: "demo", action: { kind: "commit", expectedHead: tracking, paths: ["example.txt"], message: "Selected fixture change" } };
  await rejected(client, "preview_git_action", { ...request, action: { ...request.action, paths: ["other.txt"] } });
  const stale = await call(client, "preview_git_action", request);
  await writeFile(join(project, "example.txt"), "external edit\n");
  await rejected(client, "apply_git_action", { actionId: stale.actionId, checksum: stale.checksum });
  await writeFile(join(project, "example.txt"), "chosen\n");
  const c = await call(client, "preview_git_action", request);
  const done = await call(client, "apply_git_action", { actionId: c.actionId, checksum: c.checksum });
  assert.equal(git("rev-parse", "HEAD"), done.head);
  assert.equal(git("show", "HEAD:example.txt"), "chosen");
  assert.equal(git("show", "HEAD:other.txt"), "original");
  assert.equal(git("show", ":other.txt"), "unrelated staged");
  assert.equal(await readFile(join(project, "other.txt"), "utf8"), "unrelated unstaged\n");
  assert.equal(git("diff", "--cached", "--name-only"), "other.txt");
  assert.equal((await call(client, "get_git_action", { actionId: c.actionId })).state, "completed");
});


test("HTTPS publication previews the exact outgoing range and consumes the owner's approval once",
  { skip: (!process.env.BRIDGE_TEST_TLS_CERT || !process.env.BRIDGE_TEST_TLS_KEY) && "Optional capability: local TLS publication fixture", timeout: 65_000 }, async (t) => {
    const { client, project, config, state, scratch } = await fixture(t, "");
    const executable = process.env.CODEX_BRIDGE_GIT || "git";
    const git = (...args) => execFileSync(executable, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
    git("init", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "user.name", "Bridge Test");
    git("config", "user.email", "bridge@example.invalid");
    git("add", "example.txt");
    git("commit", "-m", "Base");
    const base = git("rev-parse", "HEAD");
    const bare = join(scratch, "fixture.git");
    git("clone", "--bare", ".", bare);
    git("--git-dir", bare, "config", "http.receivepack", "true");
    const server = httpsServer({
      cert: await readFile(process.env.BRIDGE_TEST_TLS_CERT),
      key: await readFile(process.env.BRIDGE_TEST_TLS_KEY),
    }, (request, response) => {
      const url = new URL(request.url, "https://localhost");
      const discovery = request.method === "GET" && url.pathname === "/fixture.git/info/refs";
      const authorized = ["git-upload-pack", "git-receive-pack"];
      const rpc = discovery ? url.searchParams.get("service") : request.method === "POST" ? url.pathname.split("/").at(-1) : null;
      if (!authorized.includes(rpc) || !url.pathname.startsWith("/fixture.git/")) {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.setHeader("Content-Type", "application/x-" + rpc + (discovery ? "-advertisement" : "-result"));
      const backend = spawn(executable, [rpc.slice(4), "--stateless-rpc", ...(discovery ? ["--advertise-refs"] : []), bare],
        { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      if (discovery) {
        const service = "# service=" + rpc + "\n";
        response.write((4 + Buffer.byteLength(service)).toString(16).padStart(4, "0") + service + "0000");
      }
      request.pipe(backend.stdin);
      backend.stdin.on("error", () => {});
      backend.stdout.pipe(response, { end: false });
      backend.on("close", () => response.end());
      backend.on("error", () => response.destroy());
    });
    await new Promise((done, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", done);
    });
    t.after(() => new Promise(done => server.close(done)));
    const url = "https://127.0.0.1:" + server.address().port + "/fixture.git";
    git("remote", "add", "origin", url);
    git("config", "protocol.version", "0");
    git("config", "http.sslBackend", "openssl");
    git("config", "http.sslCAInfo", process.env.BRIDGE_TEST_TLS_CERT);
    const owner = JSON.parse(await readFile(config, "utf8"));
    owner.projects[0].workflow = { branch: "main", pushRemote: { name: "origin", httpsUrl: url } };
    await writeFile(config, JSON.stringify(owner));
    await writeFile(join(project, "example.txt"), "approved outgoing change\n");
    git("commit", "-am", "Outgoing");
    const head = git("rev-parse", "HEAD");
    const action = { projectId: "demo", action: { kind: "push", expectedHead: head } };
    const p = await call(client, "preview_git_action", action);
    assert.equal(p.remoteHead, base);
    assert.deepEqual(p.commits, [head]);
    assert.equal(p.localApprovalRequired, true);
    assert.equal(git("--git-dir", bare, "rev-parse", "main"), base);
    await rejected(client, "apply_git_action", { actionId: p.actionId, checksum: p.checksum });
    execFileSync(process.execPath, [entryPoint, "approve-git-push", p.actionId, p.checksum], {
      env: { ...process.env, CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config }, stdio: "pipe" });
    const applied = await call(client, "apply_git_action", { actionId: p.actionId, checksum: p.checksum });
    assert.equal(applied.authorization, "owner_local_approval");
    assert.equal(git("--git-dir", bare, "rev-parse", "main"), head);
    await rejected(client, "apply_git_action", { actionId: p.actionId, checksum: p.checksum });

    owner.projects[0].trustedDeveloper = true;
    owner.projects[0].binaryResources = ["approved.png"];
    await writeFile(config, JSON.stringify(owner));
    const binary = Buffer.from([137,80,78,71,0,255,1]);
    await writeFile(join(project, "approved.png"), binary);
    owner.projects[0].freedomMode = {fileBytes:2 * 1024 * 1024};
    await writeFile(config, JSON.stringify(owner));
    const largeSources = new Map([
      ["preprocess.cpp", "//" + "a".repeat(157997) + "\n"],
      ["large.cpp", "\uFEFF//" + "b".repeat(1_100_000) + " \uFFFD\n"],
    ]);
    for (const [path, content] of largeSources) await writeFile(join(project, path), content);
    const commit = await call(client, "preview_git_action", { projectId: "demo",
      action: { kind: "commit", expectedHead: head, paths: ["approved.png", ...largeSources.keys()], message: "Fixture sources and binary" } });
    const newHead = (await call(client, "apply_git_action", { actionId: commit.actionId, checksum: commit.checksum })).head;
    const outgoing = await call(client, "preview_git_action", { projectId: "demo", action: { kind: "push", expectedHead: newHead } });
    assert.equal(outgoing.localApprovalRequired, false);
    await rejected(client, "apply_git_action", { actionId: outgoing.actionId, checksum: outgoing.checksum });
    assert.equal(git("--git-dir", bare, "rev-parse", "main"), head);
    const pushed = await call(client, "apply_git_action", { actionId: outgoing.actionId, checksum: outgoing.checksum, confirmPush: true });
    assert.equal(pushed.authorization, "local_project_policy");
    assert.equal(git("--git-dir", bare, "rev-parse", "main"), newHead);
    assert.deepEqual(execFileSync(executable, ["--git-dir", bare, "show", "main:approved.png"]), binary);
    for (const [path, content] of largeSources) {
      const published = execFileSync(executable, ["--git-dir", bare, "show", "main:" + path], {maxBuffer:2 * 1024 * 1024});
      assert.deepEqual(published, Buffer.from(content));
    }
  });


test("Trusted Developer patches the project with HEAD and exact-byte guards and keeps workspace optional", { timeout: 30_000 }, async (t) => {
  const { client, project, config } = await fixture(t, "");
  const executable = process.env.CODEX_BRIDGE_GIT || "git";
  const git = (...args) => execFileSync(executable, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Bridge Test");
  git("config", "user.email", "bridge@example.invalid");
  git("add", "example.txt");
  git("commit", "-m", "Base");
  const expectedHead = git("rev-parse", "HEAD");
  const settings = JSON.parse(await readFile(config, "utf8"));
  settings.projects[0].workflow = { branch: "main" };
  await writeFile(config, JSON.stringify(settings));
  const existing = "example.txt", added = "src/nested/review.ts";
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const original = await readFile(join(project, existing));
  const args = { projectId: "demo", expectedHead, description: "Direct test", reason: "Exact patch fixture", changes: [
    { path: existing, expectedHash: sha(original), content: "Updated without preparing a workspace\n" },
    { path: added, expectedHash: null, content: "export const test = true;\n" },
  ] };
  await rejected(client, "prepare_patch", args);
  settings.projects[0].trustedDeveloper = true;
  await writeFile(config, JSON.stringify(settings));
  await rejected(client, "prepare_patch", { ...args, changes: [{ path: ".env", expectedHash: null, content: "blocked\n" }] });
  await rejected(client, "prepare_patch", { ...args, changes: [{ ...args.changes[0], expectedHash: "0".repeat(64) }] });
  const patch = await call(client, "prepare_patch", args);
  assert.equal(patch.workspaceId, undefined);
  assert.deepEqual(await readFile(join(project, existing)), original);
  const applied = await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  assert.equal(applied.status, "applied");
  assert.ok(applied.operationId);
  assert.equal(await readFile(join(project, added), "utf8"), args.changes[1].content);
  assert.equal(git("rev-parse", "HEAD"), expectedHead);
  assert.ok((await call(client, "list_project_tree", { projectId: "demo" })).files.some(file => file.path === added));
});

test("Trusted Developer agent and native reviews receive only the requested isolated Git changes",
  { skip: !fixtureCli, timeout: 55_000 }, async (t) => {
    const { client, project, config, state } = await fixture(t, fixtureCli);
    const executable = process.env.CODEX_BRIDGE_GIT || "git";
    const git = (...args) => execFileSync(executable, args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
    const file = (name, contents) => writeFile(join(project, name), contents);
    git("init", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "user.name", "Bridge Test");
    git("config", "user.email", "bridge@example.invalid");
    await file("later.ts", "export const later = 1;\n");
    await file("signing.properties", "blocked fixture\n");
    git("add", "example.txt", "later.ts", "signing.properties", "credential-sample.txt");
    git("commit", "-m", "Original");
    const first = git("rev-parse", "HEAD");
    await file("later.ts", "export const later = 2;\n");
    git("add", "later.ts");
    git("commit", "-m", "Next");
    const head = git("rev-parse", "HEAD");
    const settings = JSON.parse(await readFile(config, "utf8"));
    settings.projects[0].trustedDeveloper = true;
    settings.projects[0].workflow = { branch: "main" };
    settings.codexProfiles = { ...settings.codexProfiles, ivan: { ...binding("ivan"), enabled: true, readProjects: ["demo"], editProjects: [] } };
    await writeFile(config, JSON.stringify(settings));
    const ivan = join(state, "codex-profiles", "ivan");
    await mkdir(ivan, { recursive: true });
    await writeFile(join(ivan, "auth.json"), "ivan-fixture@example.invalid");
    const patch = await call(client, "prepare_patch", { projectId: "demo", expectedHead: head, description: "One operation",
      reason: "Exact journal review", changes: [{ path: "example.txt",
        expectedHash: createHash("sha256").update(await readFile(join(project, "example.txt"))).digest("hex"),
        content: "EXACT_OPERATION_TEXT\n" }] });
    const applied = await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
    await file("example.txt", "AFTER_OPERATION_DIFFERENT\n");
    await file("later.ts", "export const later = 3; // STAGED_LATER\nconst secret = decode(fields[1]);\n");
    git("add", "later.ts");
    await file("later.ts", "export const later = 4; // UNSTAGED_LATER\nconst secret = decode(fields[2]);\n");
    await file("new-review.ts", "export const FULL_REPOSITORY_SENTINEL = true;\n");
    await file(".env", "SYNTHETIC_PROTECTED_DATA\n");
    await file("signing.properties", "different blocked fixture\n");
    const originalStatus = git("status", "--porcelain", "--untracked-files=all");
    const wait = ({ taskId }) => call(client, "wait_for_task", { taskId, timeoutMs: 15000 });
    await rejected(client, "ask_codex", { projectId: "demo", prompt: "Inspect", contextMode: "inline" });
    await rejected(client, "ask_codex", { projectId: "read-only", prompt: "Inspect" });
    await rejected(client, "start_review", { projectId: "read-only", reviewTarget: { type: "uncommitted" } });
    const agent = await wait(await call(client, "ask_codex", {
      projectId: "demo", contextMode: "agent", prompt: "Test repository discovery",
    }));
    assert.equal(agent.state, "completed", JSON.stringify(agent));
    assert.match(agent.result.answer, /MM later\.ts/);
    assert.match(agent.result.answer, /\?\? new-review\.ts/);
    assert.match(agent.result.answer, /FULL_REPOSITORY_SENTINEL/);
    assert.match(agent.result.answer, new RegExp(first));
    const review = (reviewTarget) => call(client, "start_review", {
      projectId: "demo", profileId: "ivan", model: "ivan-model", reasoningEffort: "high", reviewTarget,
    });
    const live = await wait(await review({ type: "uncommitted" }));
    assert.equal(live.state, "completed", JSON.stringify(live));
    assert.match(live.result.answer, /ivan review_model="ivan-model" model_reasoning_effort="high"/);
    assert.match(live.result.answer, process.platform === "win32" ? /\bcustom\b/ : /uncommittedChanges/);
    assert.match(live.result.answer, /STAGED_LATER/);
    assert.match(live.result.answer, /UNSTAGED_LATER/);
    assert.match(live.result.answer, /secret = decode\(fields\[2\]\)/);
    assert.match(live.result.answer, /\?\? new-review\.ts/);
    assert.doesNotMatch(live.result.answer, /signing\.properties|\.env|credential-sample/);
    assert.equal(live.result.repositoryContext.coverage, "partial");
    assert.ok(live.result.repositoryContext.diagnostics.some(x => x.rule === "provider_token"));
    assert.equal(live.result.runtime.model, "ivan-model");
    assert.equal(live.result.runtime.reasoningEffort, "high");
    assert.equal((await call(client, "get_task_usage", { taskId: live.taskId })).usage.task.total, 25);
    const operation = await wait(await review({ type: "operation", operationId: applied.operationId }));
    assert.equal(operation.state, "completed", JSON.stringify(operation));
    assert.match(operation.result.answer, /EXACT_OPERATION_TEXT/);
    assert.doesNotMatch(operation.result.answer, /AFTER_OPERATION_DIFFERENT|later\.ts|new-review\.ts/);
    assert.equal(operation.result.repositoryContext.changedFiles, 1);
    assert.match(operation.result.repositoryContext.operationChecksum, /^[a-f0-9]{64}$/);
    for (const target of [{ type: "commit", commit: head }, { type: "range", from: first, to: head }]) {
      const historical = await wait(await review(target));
      assert.equal(historical.state, "completed", JSON.stringify(historical));
      assert.match(historical.result.answer, /later = 2/);
      assert.doesNotMatch(historical.result.answer, /STAGED_LATER|UNSTAGED_LATER|AFTER_OPERATION/);
      assert.equal(historical.result.repositoryContext.from, first);
      assert.equal(historical.result.repositoryContext.to, head);
    }
    assert.equal(git("status", "--porcelain", "--untracked-files=all"), originalStatus);
    assert.equal(git("rev-parse", "HEAD"), head);
    await file("sleep-review.txt", "cancel fixture\n");
    const running = await review({ type: "uncommitted" });
    let active;
    for (let attempt = 0; attempt < 80; attempt++) {
      active = await call(client, "get_task_status", { taskId: running.taskId });
      if (active.state !== "running" || active.events.some(event => event.event === "review.started")) break;
      await delay(100);
    }
    assert.equal(active.state, "running", taskDiagnostic(active));
    assert.ok(active.events.some(event => event.event === "review.started"), taskDiagnostic(active));
    await call(client, "cancel_task", { taskId: running.taskId });
    const stopped = await wait(running);
    assert.equal(stopped.state, "cancelled", taskDiagnostic(stopped));
    const shortReview = await call(client, "start_review", {
      projectId: "demo", reviewTarget: { type: "uncommitted" }, profileId: "ivan", timeoutSeconds: 2,
    });
    const timedReview = await wait(shortReview);
    assert.equal(timedReview.state, "timed_out", taskDiagnostic(timedReview));
    assert.equal(timedReview.timeoutSeconds, 2);
    assert.equal(timedReview.result.error, "CODEX_TIMEOUT");
  });


test("release commit paginates a removed tree and commits binary, workflow and text as one exact set",
  { skip: process.platform !== "win32", timeout: 100_000 }, async (t) => {
    const { client, project, config } = await fixture(t, "");
    const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git", args, { cwd: project, stdio: "pipe" });
    const text = (...args) => git(...args).toString().trim();
    const archived = Array.from({ length: 155 }, (_, i) => "old/item-" + String(i).padStart(3, "0") + ".txt");
    await mkdir(join(project, "old"));
    await mkdir(join(project, ".github", "workflows"), { recursive: true });
    const workflow = ".github/workflows/ci.yml";
    const originalWorkflow = "name: Old\n";
    for (const path of archived) await writeFile(join(project, path), "archive fixture\n");
    await writeFile(join(project, workflow), originalWorkflow);
    const binary = Buffer.from([137,80,78,71,13,10,26,10,0,255,1]);
    await writeFile(join(project, "input.png"), binary);
    await writeFile(join(project, "unrelated.txt"), "base\n");
    git("init", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "user.name", "Bridge Fixture");
    git("config", "user.email", "bridge@example.invalid");
    git("add", "old", "example.txt", workflow, "input.png", "unrelated.txt");
    git("commit", "-m", "Base");
    const expectedHead = text("rev-parse", "HEAD"), projectId = "demo";
    const owner = JSON.parse(await readFile(config, "utf8"));
    Object.assign(owner.projects[0], { trustedDeveloper: true, workflow: { branch: "main" },
      binaryResources: ["input.png", "copied.png"], workflowWriteFiles: [workflow] });
    await writeFile(config, JSON.stringify(owner));
    const a = await call(client, "preview_project_archive", { projectId, expectedHead, paths: ["old"] });
    const archive = await call(client, "apply_project_archive", { archiveId: a.archiveId, checksum: a.checksum, expectedHead });
    const ids = [];
    for (const operation of [
      { kind: "remove_tree", source: "old", archiveId: a.archiveId, archiveSha256: archive.archiveSha256 },
      { kind: "copy_binary", source: "input.png", destination: "copied.png" },
      { kind: "write_workflow", path: workflow, expectedSha256: createHash("sha256").update(originalWorkflow).digest("hex"), content: "name: New\n" },
    ]) {
      const p = await call(client, "preview_structural_operation", { projectId, expectedHead, operation });
      assert.equal((await call(client, "apply_structural_operation", { operationId: p.operationId, checksum: p.checksum, expectedHead })).state, "applied");
      ids.push(p.operationId);
    }
    owner.projects[0].archivedPaths = ["old"];
    await writeFile(config, JSON.stringify(owner));
    await writeFile(join(project, "example.txt"), "changed\r\n");
    await writeFile(join(project, "unrelated.txt"), "staged\n");
    git("add", "unrelated.txt");
    await writeFile(join(project, "unrelated.txt"), "unstaged\n");
    const paths = [...archived, workflow, "copied.png", "example.txt"];
    const first = await call(client, "get_project_git_status", { projectId, limit: 150 });
    const second = await call(client, "get_project_git_status", { projectId, cursor: first.nextCursor });
    assert.ok(first.totalChanges >= 159);
    assert.equal(second.nextCursor, null);
    const all = [...first.changes, ...second.changes].map(x => x.path);
    assert.ok(paths.every(path => all.includes(path)));
    await writeFile(join(project, "fresh.txt"), "changed status\n");
    await rejected(client, "get_project_git_status", { projectId, cursor: first.nextCursor });
    const request = { projectId, action: { kind: "commit", expectedHead, paths, operationIds: ids, message: "Synthetic release" } };
    const plan = await call(client, "preview_git_action", request);
    assert.equal(plan.totalPaths ?? plan.paths.length, paths.length);
    await writeFile(join(project, "copied.png"), Buffer.concat([binary, Buffer.from([2])]));
    await rejected(client, "apply_git_action", { actionId: plan.actionId, checksum: plan.checksum });
    await writeFile(join(project, "copied.png"), binary);
    const done = await call(client, "apply_git_action", { actionId: plan.actionId, checksum: plan.checksum });
    assert.equal(text("rev-parse", "HEAD^"), expectedHead);
    assert.equal(text("rev-parse", "HEAD"), done.head);
    assert.equal(text("ls-tree", "-r", "HEAD", "old"), "");
    assert.deepEqual(git("show", "HEAD:copied.png"), binary);
    assert.deepEqual(git("show", "HEAD:example.txt"), Buffer.from("changed\r\n"));
    assert.equal(text("show", "HEAD:" + workflow), "name: New");
    assert.equal(text("show", ":unrelated.txt"), "staged");
    assert.equal(await readFile(join(project, "unrelated.txt"), "utf8"), "unstaged\n");
    assert.equal(text("diff", "--cached", "--name-only"), "unrelated.txt");
  });

test("release dispatch pins workflow, branch, SHA and draft digest and consumes a receipt once", { timeout: 45_000 }, async (t) => {
  const { project, config, state, scratch } = await fixture(t, "");
  const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  const sha = value => createHash("sha256").update(value).digest("hex");
  const sign = "name: Sign example\n";
  const publish = "name: Publish example\n";
  await mkdir(join(project, ".github", "workflows"), { recursive: true });
  await writeFile(join(project, ".github", "workflows", "sign.yml"), sign);
  await writeFile(join(project, ".github", "workflows", "publish.yml"), publish);
  git("init", "-b", "main");
  git("config", "core.autocrlf", "false");
  git("config", "user.name", "Bridge Fixture");
  git("config", "user.email", "bridge@example.invalid");
  git("add", ".github", "example.txt");
  git("commit", "-m", "Base");
  const expectedHead = git("rev-parse", "HEAD");
  const owner = JSON.parse(await readFile(config, "utf8"));
  owner.projects[0].trustedDeveloper = true;
  owner.projects[0].workflow = { branch: "main", pushRemote: { name: "origin", httpsUrl: "https://github.com/example/fixture.git" },
    releaseWorkflows: { sign: { file: "sign.yml", sha256: sha(sign) }, publish: { file: "publish.yml", sha256: sha(publish) } } };
  await writeFile(config, JSON.stringify(owner));
  const remote = join(scratch, "fixture-remote-sha.txt");
  const log = join(scratch, "fixture-posts.txt");
  await writeFile(remote, expectedHead);
  const mock = new URL("./fake-release-api.mjs", import.meta.url).href;
  const client = await connect({ CODEX_BRIDGE_CONFIG: config, CODEX_BRIDGE_STATE: state,
      CODEX_BRIDGE_GITHUB_TOKEN: ["synthetic", "gh", "credential", "fixture"].join("-"), NODE_OPTIONS: "--preserve-symlinks --preserve-symlinks-main --import=" + mock,
    BRIDGE_RELEASE_FIXTURE_SHA: remote, BRIDGE_RELEASE_FIXTURE_LOG: log, BRIDGE_RELEASE_FIXTURE_EXPECTED: expectedHead });
  t.after(() => client.close());
  const projectId = "demo";
  const draft = await call(client, "get_project_release_draft", { projectId, expectedHead, tag: "v1.2.3" });
  assert.equal(draft.release.releaseId, 431);
  const signing = { projectId, request: { kind: "sign", expectedHead, sign: true } };
  await rejected(client, "preview_release_dispatch", { ...signing, request: { ...signing.request, sign: false } });
  const a = await call(client, "preview_release_dispatch", signing);
  await writeFile(remote, "0".repeat(40));
  await rejected(client, "apply_release_dispatch", { dispatchId: a.dispatchId, checksum: a.checksum, confirmDispatch: true });
  await assert.rejects(() => readFile(log), { code: "ENOENT" });
  await writeFile(remote, expectedHead);
  const accepted = await call(client, "apply_release_dispatch", { dispatchId: a.dispatchId, checksum: a.checksum, confirmDispatch: true });
  assert.equal(accepted.runId, 82);
  await rejected(client, "apply_release_dispatch", { dispatchId: a.dispatchId, checksum: a.checksum, confirmDispatch: true });
  assert.equal((await call(client, "get_release_dispatch_status", { dispatchId: a.dispatchId })).run.expectedHead, expectedHead);
  const approval = { projectId, request: { kind: "publish", expectedHead, tag: "v1.2.3", releaseId: 431, assetSha256: "a".repeat(64) } };
  await rejected(client, "preview_release_dispatch", { ...approval, request: { ...approval.request, assetSha256: "b".repeat(64) } });
  const p = await call(client, "preview_release_dispatch", approval);
  await rejected(client, "apply_release_dispatch", { dispatchId: p.dispatchId, checksum: p.checksum });
  assert.equal((await call(client, "apply_release_dispatch", { dispatchId: p.dispatchId, checksum: p.checksum, confirmDispatch: true })).runId, 83);
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line)), [
    { ref: "main", inputs: { sign: true } }, { ref: "main", inputs: { release_id: "431" } },
  ]);
});

test("restores timeout and cancellation checkpoints and reads a full paged diff", { skip: !fixtureCli }, async (t) => {
  const { client, project } = await fixture(t, fixtureCli);
  const capabilities = await call(client, "get_project_capabilities", { projectId: "demo" });
  assert.equal(capabilities.taskTimeoutSeconds.edit, 3600);
  assert.equal(capabilities.checks.checks[0].timeoutSeconds, 600);
  const files = ["example.txt"];
  const projectId = "demo";
  const { workspaceId } = await call(client, "create_workspace", { projectId, files });
  const input = { projectId, files, prompt: "Fixture large checkpoint", engineering: { workspaceId, baseRevision: 0 } };

  const timed = await call(client, "start_task", { ...input, timeoutSeconds: 2 });
  const failed = await completed(client, timed.taskId);
  assert.equal(failed.state, "timed_out", taskDiagnostic(failed));
  assert.equal(failed.timeoutSeconds, 2);
  assert.equal(failed.lastMessage, "Fixture saved intermediate edits");
  assert.equal(failed.checkpoint.terminal, true);
  assert.equal(failed.changedFileCount, 1);

  const first = (await call(client, "get_diff", { taskId: timed.taskId })).review;
  assert.equal(first.truncated, true);
  assert.equal(first.storageComplete, true);
  assert.equal(first.applicable, true);
  assert.equal(first.partialResult, true);
  const next = (await call(client, "get_diff", { taskId: timed.taskId, offset: first.nextOffset, expectedHash: first.patchSha256 })).review;
  assert.ok(next.patch);
  assert.equal(next.nextOffset, null);
  assert.equal(createHash("sha256").update(first.patch + next.patch).digest("hex"), first.patchSha256);
  const filePage = await call(client, "read_task_file", { taskId: timed.taskId, path: files[0], limit: 32 });
  assert.match(filePage.text, /^checkpoint line number 0/);
  assert.equal(filePage.sha256, first.files[0].afterSha256);
  await rejected(client, "get_diff", { taskId: timed.taskId, expectedHash: "0".repeat(64) });
  await rejected(client, "prepare_codex_import", { taskId: timed.taskId });

  const unlimited = await call(client, "start_task", { ...input, timeoutSeconds: null });
  const active = await call(client, "wait_for_task", { taskId: unlimited.taskId, timeoutMs: 6500 });
  assert.equal(active.state, "running");
  assert.equal(active.timeoutSeconds, null);
  assert.equal(active.checkpoint.terminal, false);
  assert.equal(active.checkpoint.changedFileCount, 1);
  await call(client, "cancel_task", { taskId: unlimited.taskId });
  const cancelled = await completed(client, unlimited.taskId);
  assert.equal(cancelled.state, "cancelled", taskDiagnostic(cancelled));
  assert.equal(cancelled.checkpoint.checksum, active.checkpoint.checksum);
  const originalSession = await call(client, "send_feedback", {
    taskId: cancelled.taskId, checkpointChecksum: cancelled.checkpoint.checksum, prompt: "Write:71",
  });
  const originalResult = await completed(client, originalSession.taskId);
  assert.equal(originalResult.state, "completed");
  assert.equal(originalResult.sessionId, cancelled.sessionId);
  const continued = await call(client, "send_feedback", {
    taskId: cancelled.taskId, mode: "new_session", checkpointChecksum: cancelled.checkpoint.checksum, prompt: "Write:72",
  });
  const resumed = await completed(client, continued.taskId);
  assert.equal(resumed.state, "completed");
  const after = await call(client, "read_task_file", { taskId: continued.taskId, path: files[0] });
  assert.equal(after.text, "Bridge fixture 72\n");

  const patch = await call(client, "prepare_codex_import", { taskId: timed.taskId, checkpointChecksum: failed.checkpoint.checksum });
  assert.equal(patch.truncated, true);
  await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  await rejected(client, "prepare_codex_import", { taskId: continued.taskId });
  assert.equal(await readFile(join(project, files[0]), "utf8"), "Bridge fixture 37\n");
});

test("checkpoint remains available after forced Bridge exit", { skip: !fixtureCli }, async (t) => {
  const { client, scratch, state, config } = await fixture(t, fixtureCli);
  const task = await call(client, "start_task", { projectId: "demo", files: ["example.txt"],
    prompt: "Fixture large checkpoint", timeoutSeconds: null });
  const active = await call(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 6500 });
  assert.equal(active.state, "running", taskDiagnostic(active));
  assert.equal(active.checkpoint.changedFileCount, 1);
  process.kill(client.bridgePid, "SIGKILL");
  await client.close();
  const next = await connect({ CODEX_BRIDGE_STATE: state, CODEX_BRIDGE_CONFIG: config, CODEX_BRIDGE_CLI: fixtureCli,
    CODEX_BRIDGE_SONYA_HOME: join(scratch, "codex-home") });
  t.after(() => next.close());
  const recovered = await call(next, "get_task_status", { taskId: task.taskId });
  assert.equal(recovered.state, "interrupted");
  assert.equal(recovered.checkpoint.checksum, active.checkpoint.checksum);
  const inspected = await call(next, "read_task_file", { taskId: task.taskId, path: "example.txt", limit: 32 });
  assert.match(inspected.text, /^checkpoint line number 0/);
});

test("a synthetic Codex process executes beyond 600 seconds", {
  skip: (!fixtureCli || process.env.CODEX_BRIDGE_LONG_SMOKE !== "1") && "Optional capability: long-duration smoke", timeout: 645_000,
}, async (t) => {
  const { client } = await fixture(t, fixtureCli);
  const task = await call(client, "ask_codex", { projectId: "demo", files: ["example.txt"], prompt: "Fixture long check" });
  assert.equal(task.timeoutSeconds, 3600);
  let result;
  do {
    result = await call(client, "wait_for_task", { taskId: task.taskId, timeoutMs: 15_000 });
  } while (result.state === "running");
  assert.equal(result.state, "completed");
  assert.ok(result.result.codexElapsedMs > 600000);
});


test("Freedom Mode captures directory text, pages large files and adds a new path transactionally", async (t) => {
  const { client, project, config } = await fixture(t, "");
  const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].freedomMode = {};
  await writeFile(config, JSON.stringify(policy));
  git("init", "-b", "main");
  git("config", "user.name", "Bridge Test");
  git("config", "user.email", "bridge@example.invalid");
  await mkdir(join(project, "src"));
  for (let i = 0; i < 80; ++i) await writeFile(join(project, "src", "fixture-" + i + ".ts"), "export const value = 1;\n");
  const longText = "/*" + "a".repeat(1_110_000) + "*/\n";
  await writeFile(join(project, "src", "large.ts"), longText);
  await writeFile(join(project, "src", ".env"), "SYNTHETIC_PRIVATE_VALUE\n");
  git("add", "src/fixture-0.ts");
  git("commit", "-m", "Base");
  const w = await call(client, "create_workspace", { projectId: "demo", scope: ["src"] });
  assert.equal(w.fileCount, 81);
  assert.equal(w.files.some(x => x.path.endsWith(".env")), false);
  const first = await call(client, "read_file_content", { projectId: "demo", workspaceId: w.workspaceId, path: "src/large.ts" });
  assert.equal(first.totalCharacters, longText.length);
  const next = await call(client, "read_file_content", { projectId: "demo", workspaceId: w.workspaceId, path: "src/large.ts", offset: first.nextOffset, expectedHash: first.checksum });
  assert.ok(next.text.length);
  const patch = await call(client, "prepare_patch", { workspaceId: w.workspaceId, baseRevision:0, description:"Create a component", reason:"Regression",
    changes: [{ path:"src/new/module.ts",content:"export const added = 1;\n" },
      {path:"src/large.ts",content:longText.replace("a","b")}] });
  await call(client, "apply_patch", { patchId: patch.patchId, approvalHash: patch.approvalHash });
  assert.equal((await call(client,"get_file_info",{ projectId:"demo", workspaceId:w.workspaceId,path:"src/new/module.ts" })).changed, true);
  await assert.rejects(readFile(join(project,"src","new","module.ts")), { code: "ENOENT" });
  const diffPage = await call(client, "get_workspace_diff", {workspaceId:w.workspaceId, limit:100});
  assert.equal(diffPage.nextOffset, 100);
  assert.ok(diffPage.totalCharacters > 1_000_000);
  await rejected(client, "get_workspace_diff", {workspaceId:w.workspaceId, offset:diffPage.nextOffset});
  const diffNext = await call(client, "get_workspace_diff", {workspaceId:w.workspaceId, offset:diffPage.nextOffset, expectedHash:diffPage.checksum, limit:100});
  assert.equal(diffNext.nextOffset, 200);
  assert.equal(diffNext.checksum, diffPage.checksum);
  const limits = await call(client,"get_bridge_limits",{projectId:"demo"});
  assert.equal(limits.limits.find(item=>item.name==="storedWorkspaces").value,null);
});


test("Freedom Mode scope selects literal directories and exact files without exposing siblings", async t => {
  const {client, project, config, scratch} = await fixture(t, "");
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].freedomMode = {};
  policy.projects[0].readOnlyFiles = ["docs/locked.md"];
  await writeFile(config, JSON.stringify(policy));
  execFileSync(process.env.CODEX_BRIDGE_GIT || "git", ["init", "-b", "main"], {cwd: project, stdio: "pipe"});
  for (const dir of ["src[1]", "src1", "docs"]) await mkdir(join(project, dir));
  for (const path of ["src[1]/one.ts", "src1/hidden.ts", "docs/one.md", "docs/two.md", "docs/locked.md"]) {
    await writeFile(join(project, path), "Synthetic content\n");
  }
  const create = scope => call(client, "create_workspace", {projectId: "demo", scope});
  const mixed = await create(["src[1]", "docs/one.md"]);
  assert.deepEqual(mixed.files.map(file => file.path).sort(), ["docs/one.md", "src[1]/one.ts"]);
  const exact = await create(["docs/two.md"]);
  assert.deepEqual(exact.files.map(file => file.path), ["docs/two.md"]);

  const expectFailure = async (path, code) => {
    const result = await client.callTool({name: "create_workspace", arguments: {projectId: "demo", scope: ["src[1]", path]}});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, code, result.content[0]?.text);
    assert.equal(result.structuredContent.stage, "scope_resolution");
  };
  await expectFailure("docs/missing.md", "SCOPE_PATH_NOT_FOUND");
  await expectFailure("docs/locked.md", "SCOPE_FILE_DENIED");
  await expectFailure("docs/.env", "SCOPE_PATH_DENIED");
  await expectFailure("../outside.txt", "SCOPE_PATH_DENIED");
  await expectFailure("docs/one.md/nested.ts", "SCOPE_UNSAFE_PATH");
  await mkdir(join(scratch, "outside"));
  await writeFile(join(scratch, "outside", "only.md"), "Outside\n");
  try {
    await symlink(join(scratch, "outside"), join(project, "linked"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
    t.diagnostic("This test environment disallows creating directory links.");
    return;
  }
  await expectFailure("linked/only.md", "SCOPE_UNSAFE_PATH");
});

test("isolated start_task accepts mixed scope in the supplied copy", {skip: !fixtureCli}, async t => {
  const {client, project, config, env} = await fixture(t, fixtureCli);
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].freedomMode = {};
  await writeFile(config, JSON.stringify(policy));
  execFileSync(process.env.CODEX_BRIDGE_GIT || "git", ["init", "-b", "main"], {cwd: project, stdio: "pipe"});
  await mkdir(join(project, "src"));
  await writeFile(join(project, "src", "module.ts"), "export const value = 1;\n");
  await writeFile(join(project, "unselected.md"), "Do not include\n");
  const args = {projectId: "demo", executionMode: "isolated", idempotencyKey: "9cc3a4ca-64f1-435a-ad0f-951bafd50b48",
    scope: ["src", "example.txt"], prompt: "Change 37 to 42"};
  const [task, retry] = await Promise.all([call(client, "start_task", args), call(client, "start_task", args)]);
  assert.equal(retry.taskId, task.taskId);
  assert.deepEqual(task.files, ["example.txt", "src/module.ts"]);
  const result = await completed(client, task.taskId, 24000);
  assert.equal(result.state, "completed", taskDiagnostic(result));
  const reconnected = await connect(env);
  t.after(() => reconnected.close());
  const recovered = await call(reconnected, "get_task_by_request", { idempotencyKey: args.idempotencyKey });
  assert.equal(recovered.taskId, task.taskId);
  assert.equal(recovered.state, "completed");
  assert.equal((await call(reconnected, "start_task", args)).taskId, task.taskId);
  await rejected(reconnected, "start_task", { ...args, outputRoots:["another"] });
  assert.equal(await readFile(join(project, "example.txt"), "utf8"), "Bridge fixture 37\n");
});

test("Freedom Mode excludes unrelated documentation while hashing and building a new source", { skip: !process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE }, async t => {
  const { client, project, config } = await fixture(t, "");
  const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git",args,{ cwd:project, encoding:"utf8", stdio:"pipe" }).trim();
  git("init","-b","main");
  git("config","user.name","Bridge Test");
  git("config","user.email","bridge@example.invalid");
  await mkdir(join(project,"docs"));
  await mkdir(join(project,"src"));
  await writeFile(join(project,"docs","important-notes.md"),"Original\n");
  git("add","example.txt","docs/important-notes.md");
  git("commit","-m","Base");
  const p=JSON.parse(await readFile(config,"utf8"));
  p.buildRunner={dockerExecutable:process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE};
  Object.assign(p.projects[0],{ freedomMode:{}, readRoots:["src"], buildRunner:{imageId:"sha256:"+"a".repeat(64),inputs:["example.txt"],workspaceSourceRoots:["src"]}});
  p.projects[0].directEngineering.localChecks=[{id:"web-build",recipe:"web-build",instructions:"Fixture build",timeoutSeconds:null}];
  await writeFile(config,JSON.stringify(p));
  const {workspaceId}=await call(client,"create_workspace",{projectId:"demo",files:["docs/important-notes.md"]});
  const edit=await call(client,"prepare_patch",{workspaceId,baseRevision:0,description:"Add source and docs",reason:"Regression",
    changes:[{path:"docs/important-notes.md",content:"Updated\n"},{path:"src/new.ts",content:"export const value = 1;\n"}]});
  await call(client,"apply_patch",{patchId:edit.patchId,approvalHash:edit.approvalHash});
  const run=await call(client,"run_project_checks",{workspaceId,revision:1,checkId:"web-build"});
  let status;
  do { status=await call(client,"wait_for_check",{checkRunId:run.checkRunId,timeoutMs:15000}); }
  while (["queued","running"].includes(status.status));
  const result=await call(client,"get_check_results",{checkRunId:run.checkRunId});
  assert.equal(result.status,"completed",JSON.stringify(result));
  assert.deepEqual(result.excludedWorkspaceChanges,["docs/important-notes.md"]);
  const sha=data=>createHash("sha256").update(data).digest("hex");
  assert.equal(result.checkedSourceHash,sha(JSON.stringify([
    ["example.txt",sha(await readFile(join(project,"example.txt")))],["src/new.ts",sha("export const value = 1;\n")],
  ])));
});


test("Freedom Mode starts three independent tasks with directory context and a saved specification", { skip: !fixtureCli }, async t => {
  const {client,project,config}=await fixture(t,fixtureCli);
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.taskParallelism=null;
  policy.projects[0].freedomMode={};
  await writeFile(config,JSON.stringify(policy));
  const git=(...args)=>execFileSync(process.env.CODEX_BRIDGE_GIT || "git",args,{cwd:project,encoding:"utf8",stdio:"pipe"});
  git("init","-b","main");
  await mkdir(join(project,"src"));
  for(let index=0;index<65;index++) await writeFile(join(project,"src","module-"+index+".ts"),"export const value = 1;\n");
  await writeFile(join(project,"src","specification.md"),"Specification line.\n".repeat(500));
  const active=await Promise.all(Array.from({length:3},()=>call(client,"ask_codex",{projectId:"demo",scope:["src"],promptFile:"src/specification.md",prompt:"Inspect"})));
  assert.equal(active.every(task=>task.state==="running"),true);
  assert.equal(active.every(task=>task.files.length===66),true);
  const results=await Promise.all(active.map(task=>completed(client,task.taskId,24000)));
  assert.equal(results.every(task=>task.state==="completed" && task.accountIdentity.identityVerified),true);
});


test("Trusted Developer retains binary checkpoint pages and imports them atomically after reconnect", {skip: !fixtureCli}, async t => {
  const {client, config, project, state} = await fixture(t, fixtureCli);
  const policy = JSON.parse(await readFile(config, "utf8"));
  policy.projects[0].freedomMode = {};
  policy.projects[0].trustedDeveloper = true;
  policy.projects[0].workflow = {branch:"main"};
  await writeFile(config, JSON.stringify(policy));
  const git = (...args) => execFileSync(process.env.CODEX_BRIDGE_GIT || "git",args,{cwd:project, encoding:"utf8",stdio:"pipe"}).trim();
  git("init","-b","main");
  git("config","user.name","Bridge Test");
  git("config","user.email","bridge@example.invalid");
  git("add","example.txt");
  git("commit","-m","Baseline");
  const expectedHead = git("rev-parse","HEAD");
  const workspace = await call(client, "create_workspace", {projectId:"demo", files:["example.txt"]});
  const task = await call(client, "start_task", {projectId:"demo", files:["example.txt"], prompt:"Fixture binary checkpoint"});
  const result = await completed(client, task.taskId, 24000);
  assert.equal(result.state, "completed", taskDiagnostic(result));
  assert.equal(result.checkpoint.complete, true);
  assert.equal(result.checkpoint.changedFileCount, 2);
  const reconnected = await connect({CODEX_BRIDGE_STATE:state, CODEX_BRIDGE_CONFIG:config,
    CODEX_BRIDGE_CLI:fixtureCli, CODEX_BRIDGE_SONYA_HOME:join(dirname(state), "codex-home")});
  t.after(() => reconnected.close());
  const path = "new-feature/example.jpg";
  const target = {workspaceId:workspace.workspaceId, baseRevision:0};
  const preview = await call(reconnected, "get_diff", {taskId:task.taskId});
  assert.equal(preview.review.applicable, false);
  assert.equal(preview.review.files.find(file => file.path === path).binary, true);
  const data = [];
  let offset = 0, expectedHash;
  do {
    const page = await call(reconnected, "read_task_file", {taskId:task.taskId, path, offset, expectedHash});
    data.push(Buffer.from(page.data, "base64"));
    expectedHash = page.sha256;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(data.length, 2);
  assert.equal(createHash("sha256").update(Buffer.concat(data)).digest("hex"), expectedHash);
  const args = {taskId:task.taskId, checkpointChecksum:result.checkpoint.checksum, target};
  const patch = await call(reconnected, "prepare_codex_import", args);
  assert.equal(patch.files.length, 2);
  await mkdir(join(project, "new-feature"));
  await writeFile(join(project, path), Buffer.from([255, 216, 255, 42]));
  await rejected(reconnected, "apply_patch", {patchId:patch.patchId, approvalHash:patch.approvalHash});
  assert.equal((await call(reconnected, "get_workspace_info", {workspaceId:target.workspaceId})).revision, 0);
  await unlink(join(project, path));
  const applied = await call(reconnected, "apply_patch", {patchId:patch.patchId, approvalHash:patch.approvalHash});
  assert.equal(applied.files.length, 2);
  assert.equal((await call(reconnected, "get_workspace_info", {workspaceId:target.workspaceId})).files.find(file => file.path === path).hash, expectedHash);
  await assert.rejects(() => readFile(join(project, path)), {code:"ENOENT"});
  const diff = await call(reconnected,"get_workspace_diff",{workspaceId:target.workspaceId});
  const transfer = {workspaceId:target.workspaceId, baseRevision:1, checksum:diff.checksum, expectedHead, description:"Mixed fixture transfer"};
  const plan = await call(reconnected,"apply_workspace_to_project",{...transfer,previewOnly:true});
  assert.equal(plan.applicable,true);
  assert.equal(plan.files.length,2);
  const moved = await call(reconnected,"apply_workspace_to_project",{...transfer,previewOnly:false});
  assert.equal(moved.status,"applied",JSON.stringify(moved));
  assert.deepEqual(await readFile(join(project,path)),Buffer.concat(data));
  assert.match(await readFile(join(project,"new-feature/diagnostics-archive.mjs"),"utf8"),/export const entry/);
  assert.equal((await call(reconnected,"revert_project_operation",{operationId:moved.operationId,expectedHead})).status,"reverted");
  await assert.rejects(() => readFile(join(project,path)), {code:"ENOENT"});
  await assert.rejects(() => readFile(join(project,"new-feature/diagnostics-archive.mjs")), {code:"ENOENT"});
});

test("completed edits capture new allowed directories and flag protected outputs", { skip: !fixtureCli }, async t => {
  const {client,config,project}=await fixture(t,fixtureCli);
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].freedomMode={};
  await writeFile(config,JSON.stringify(policy));
  const workspace=await call(client,"create_workspace",{projectId:"demo",files:["example.txt"]});
  const base={projectId:"demo",files:["example.txt"],engineering:{workspaceId:workspace.workspaceId,baseRevision:0}};
  const captured=await call(client,"start_task",{...base,prompt:"Fixture unseen directory"});
  const result=await completed(client,captured.taskId);
  assert.equal(result.state, "completed", taskDiagnostic(result));
  assert.equal(result.integrationReady,true);
  const {review}=await call(client,"get_diff",{taskId:captured.taskId});
  assert.equal(review.applicable,true);
  assert.deepEqual(review.files.map(f=>f.path),["new-feature/tools/source.py"]);
  const proposal=await call(client,"prepare_codex_import",{taskId:captured.taskId,checkpointChecksum:result.checkpoint.checksum});
  const omitted=await call(client,"start_task",{...base,prompt:"Fixture protected output"});
  const incomplete=await completed(client,omitted.taskId);
  assert.equal(incomplete.state,"completed");
  assert.equal(incomplete.integrationReady,false);
  const diagnostics=await call(client,"get_task_checkpoint_omissions",{taskId:omitted.taskId});
  assert.equal(diagnostics.omitted,1);
  assert.equal(diagnostics.omissions[0].path,".env");
  assert.equal(diagnostics.omissions[0].reason,"protected_path");
  const incompleteDiff=(await call(client,"get_diff",{taskId:omitted.taskId})).review;
  assert.equal(incompleteDiff.partialResult,true);
  assert.equal(incompleteDiff.applicable,false);
  await rejected(client,"prepare_codex_import",{taskId:omitted.taskId});
  await call(client,"apply_patch",{patchId:proposal.patchId,approvalHash:proposal.approvalHash});
  await assert.rejects(readFile(join(project,"new-feature","tools","source.py")),{code:"ENOENT"});
});


test("isolated checkpoints skip verified npm diagnostics and flag unexpected cache entries", { skip: !fixtureCli }, async t => {
  const {client,config,state}=await fixture(t,fixtureCli);
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].freedomMode={};
  await writeFile(config,JSON.stringify(policy));
  const base={projectId:"demo",files:["example.txt"]};
  for (let turn=0;turn<2;turn++) {
    const operation=await call(client,"start_task",{...base,prompt:"Fixture task scratch"});
    const finished=await completed(client,operation.taskId);
    assert.equal(finished.state, "completed", taskDiagnostic(finished));
    assert.equal(finished.checkpoint.complete,true);
    assert.equal(finished.checkpoint.changedFileCount,1);
    const root=join(state,"task-scratch");
    const matches=(await readdir(root)).filter(name=>name.startsWith(operation.taskId+"-"));
    assert.equal(matches.length,1);
    assert.equal(await readFile(join(root,matches[0],"cache","npm",".private-diagnostics"),"utf8"),"Synthetic temp cache\n");
    assert.equal(await readFile(join(root,matches[0],"temp","compiler.tmp"),"utf8"),"Synthetic compiler output\n");
  }
  const good=await call(client,"start_task",{...base,prompt:"Fixture npm diagnostics"});
  const complete=await completed(client,good.taskId);
  assert.equal(complete.checkpoint.complete,true);
  assert.equal(complete.checkpoint.changedFileCount,1);
  const suspicious=await call(client,"start_task",{...base,prompt:"Fixture npm directory with source"});
  const blocked=await completed(client,suspicious.taskId);
  assert.equal(blocked.checkpoint.complete,false);
  assert.equal(blocked.checkpoint.omissions[0].path,"web/.npm-test-cache");
  assert.equal(blocked.checkpoint.omissions[0].reason,"protected_path");
});

test("owner-approved JSON fixture completes a retained checkpoint without bypassing sibling policies", { skip: !fixtureCli }, async t => {
  const {client,config,project,state}=await fixture(t,fixtureCli);
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].freedomMode={};
  await writeFile(config,JSON.stringify(policy));
  const replay="feature/fixtures/replay-v1.json";
  const target=await call(client,"create_workspace",{projectId:"demo",files:["example.txt"]});
  const started=await call(client,"start_task",{projectId:"demo",files:["example.txt"],prompt:"Fixture synthetic replay"});
  const result=await completed(client,started.taskId);
  assert.equal(result.state, "completed", taskDiagnostic(result));
  assert.ok(result.checkpoint?.checksum, taskDiagnostic(result));
  const checksum=result.checkpoint.checksum;
  assert.equal(result.checkpoint.omissions[0].reason,"protected_directory");
  const args={taskId:started.taskId,checkpointChecksum:checksum,target:{workspaceId:target.workspaceId,baseRevision:0}};
  for (const [name,input] of [["prepare_codex_import",args],["send_feedback",{taskId:started.taskId,checkpointChecksum:checksum,prompt:"Continue",mode:"session"}]]) {
    const failure=await client.callTool({name,arguments:input});
    assert.equal(failure.structuredContent?.code,"CHECKPOINT_INCOMPLETE");
  }
  policy.projects[0].files.push(replay);
  await writeFile(config,JSON.stringify(policy));
  const retained=join(state,"workspaces",started.taskId,"work","feature","fixtures");
  const sibling=join(retained,"unspecified.json");
  await writeFile(sibling,"{}");
  const recover=()=>JSON.parse(execFileSync(process.execPath,[entryPoint,"recover-task-checkpoint",started.taskId,checksum],
    {env:{...process.env,CODEX_BRIDGE_STATE:state,CODEX_BRIDGE_CONFIG:config},encoding:"utf8"}));
  assert.equal(recover().omissions[0].path,"feature/fixtures/unspecified.json");
  await unlink(sibling);
  const recovered=recover();
  assert.equal(recovered.recovered,true);
  assert.equal(recovered.checkpoint.changedFileCount,2);
  assert.equal(recovered.checkpoint.complete,true);
  const stale=await client.callTool({name:"prepare_codex_import",arguments:args});
  assert.equal(stale.structuredContent?.code,"CHECKPOINT_CHECKSUM_MISMATCH");
  const patch=await call(client,"prepare_codex_import",{...args,checkpointChecksum:recovered.checkpoint.checksum});
  assert.equal(patch.files.some(file=>file.path===replay),true);
  await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  await assert.rejects(readFile(join(project,replay)),{code:"ENOENT"});
});

test("opt-in Direct Mode selects live files and preserves the mode on continuation", { skip: !fixtureCli || process.platform !== "win32" }, async t => {
  const {client,project,config,state}=await fixture(t,fixtureCli);
  const input={projectId:"demo",files:["example.txt"],executionMode:"direct",prompt:"Test Direct Read"};
  await rejected(client,"ask_codex",input);
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].directDevelopment={readOnly:true,files:["example.txt","empty.txt"]};
  await writeFile(config,JSON.stringify(policy));
  const d=await call(client,"inspect_direct_development",{projectId:"demo",files:["example.txt","empty.txt","credential-sample.txt"]});
  assert.equal(d.workingDirectory,project);
  assert.deepEqual(d.files.map(f=>f.reason??"present"),["present","missing_file","project_policy"]);
  await rejected(client,"ask_codex",{...input,files:["credential-sample.txt"]});
  await rejected(client,"start_task",input);
  const first=await completed(client,(await call(client,"ask_codex",input)).taskId);
  assert.equal(first.state,"completed");
  assert.equal(first.executionMode,"direct");
  assert.equal(first.workingDirectory,project);
  assert.equal(first.result.answer,"Bridge fixture 37");
  assert.equal(await readFile(join(project,"example.txt"),"utf8"),"Bridge fixture 37\n");
  await writeFile(join(project,"example.txt"),"Updated by owner\n");
  const second=await completed(client,(await call(client,"send_feedback",{taskId:first.taskId,prompt:"Test Direct Read"})).taskId);
  assert.equal(second.state,"completed");
  assert.equal(second.executionMode,"direct");
  assert.equal(second.result.answer,"Updated by owner");
  assert.equal(second.result.sessionId,first.result.sessionId);
  const withInstructions={...input,prompt:"Test Direct Instructions"};
  const denied=await completed(client,(await call(client,"ask_codex",withInstructions)).taskId);
  assert.equal(denied.state,"failed");
  assert.equal(denied.result.error,"CODEX_PROJECT_INSTRUCTIONS_ACCESS_DENIED");
  assert.match(denied.result.errorDetail,/AGENTS\.md/);
  await writeFile(join(project,"AGENTS.md"),"Synthetic project guidance.\n");
  policy.projects[0].trustedDeveloper=true;
  policy.projects[0].directDevelopment.files.push("AGENTS.md");
  await writeFile(config,JSON.stringify(policy));
  const instructed=await completed(client,(await call(client,"ask_codex",withInstructions)).taskId);
  assert.equal(instructed.state,"completed");
  assert.equal(instructed.result.answer,"Updated by owner");
  await assert.rejects(readFile(join(state,"workspaces",first.taskId,"work","example.txt")),{code:"ENOENT"});
});


test("local experiment artifacts require exact owner approval and return JSON and native PNG", async t => {
  const {client,project,config}=await fixture(t,"");
  const report="lab/.outputs/comparison.json", imagePath="lab/.outputs/group-overlay.png";
  await mkdir(join(project,"lab",".outputs"),{recursive:true});
  const reportText=JSON.stringify({result:"synthetic check",score:42});
  await writeFile(join(project,report),reportText);
  const probe=await client.callTool({name:"probe_mcp_image",arguments:{}});
  const original=Buffer.from(probe.content.find(block=>block.type==="image").data,"base64");
  await writeFile(join(project,imagePath),original);
  await writeFile(join(project,"lab",".outputs","other.json"),"{}");
  const policy=JSON.parse(await readFile(config,"utf8"));
  policy.projects[0].directDevelopment={readOnly:true,readRoots:["lab"]};
  policy.projects[0].mcpArtifactFiles=[report,imagePath];
  await writeFile(config,JSON.stringify(policy));
  const read=(path,extra={})=>({projectId:"demo",path,...extra});
  const first=await call(client,"read_local_experiment_artifact",read(report,{limit:12}));
  const rest=await call(client,"read_local_experiment_artifact",read(report,{offset:first.nextOffset,expectedSha256:first.sha256}));
  assert.equal(first.text+rest.text,reportText);
  await rejected(client,"read_local_experiment_artifact",read(report,{offset:first.nextOffset}));
  await rejected(client,"read_local_experiment_artifact",read("lab/.outputs/other.json"));
  await rejected(client,"read_local_experiment_artifact",read("lab/.outputs/../example.txt"));
  const png=await client.callTool({name:"read_local_experiment_artifact",arguments:read(imagePath)});
  assert.equal(png.isError,undefined);
  assert.equal(png.content[0].type,"image");
  assert.equal(png.content[0].mimeType,"image/png");
  assert.equal(Buffer.from(png.content[0].data,"base64").subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  assert.equal(png.structuredContent.sha256,createHash("sha256").update(original).digest("hex"));
  await writeFile(join(project,report),JSON.stringify({api_key:["ghp_","ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].join("")}));
  await rejected(client,"read_local_experiment_artifact",read(report));
  policy.projects[0].directDevelopment.excludedPaths=["lab/.outputs"];
  await writeFile(config,JSON.stringify(policy));
  await rejected(client,"read_local_experiment_artifact",read(imagePath));
});

test("local experiment roots admit new reports recursively with bounded output and deny protected paths", async t => {
  const {client,project,config,scratch}=await fixture(t,"");
  const root="lab/.outputs", folder=root+"/run", report=folder+"/report.md";
  await mkdir(join(project,folder),{recursive:true});
  await mkdir(join(project,"lab/.outputs-other"),{recursive:true});
  const settings=JSON.parse(await readFile(config,"utf8"));
  settings.projects[0].mcpArtifactRoots=[root];
  await writeFile(config,JSON.stringify(settings));
  const read=(path,extra={})=>({projectId:"demo",path,...extra});
  assert.deepEqual((await call(client,"list_local_experiment_artifacts",{projectId:"demo"})).roots,[root]);
  const text="Experiment result 🎯\n".repeat(220000);
  await writeFile(join(project,report),text);
  for(const [name,value] of [["trace.jsonl",'{"count":3}\n'],["index.html","<script>/* example */</script>"],
    ["details.log","Finished"],["table.csv","frame,count\n1,2"]]){
    const path=folder+"/"+name;
    await writeFile(join(project,path),value);
    assert.equal((await call(client,"read_local_experiment_artifact",read(path))).text,value);
  }
  await writeFile(join(project,folder,"credentials.txt"),"Protected file");
  await writeFile(join(project,folder,"unsafe.jsonl"),'{"password":"'+["a","real Strong Pass 826"].join("")+'"}');
  await writeFile(join(project,"lab/.outputs-other/report.md"),"Outside");
  const first=await call(client,"read_local_experiment_artifact",read(report,{limit:19}));
  assert.equal(first.sha256,createHash("sha256").update(text).digest("hex"));
  assert.equal(first.totalCharacters,text.length);
  assert.ok(first.bytes>4*1024*1024);
  const next=await call(client,"read_local_experiment_artifact",read(report,{offset:first.nextOffset,expectedSha256:first.sha256}));
  assert.ok(text.startsWith(first.text+next.text));
  await writeFile(join(project,report),text+"new revision");
  for(const path of [folder+"/credentials.txt",folder+"/unsafe.jsonl","lab/.outputs-other/report.md",
    folder+"/../run/report.md","example.txt",folder+"//report.md"])
    await rejected(client,"read_local_experiment_artifact",read(path));
  await rejected(client,"read_local_experiment_artifact",read(report,{offset:first.nextOffset,expectedSha256:first.sha256}));
  const listing=await call(client,"list_local_experiment_artifacts",read(folder,{limit:2}));
  assert.deepEqual(listing.entries.map(x=>x.name),["details.log","index.html"]);
  const more=await call(client,"list_local_experiment_artifacts",read(folder,{after:listing.nextAfter}));
  assert.ok(more.entries.some(x=>x.name==="report.md"));
  assert.ok(!more.entries.some(x=>x.name==="credentials.txt"));
  const linkPath=folder+"/linked";
  if(await symlink(join(scratch),join(project,linkPath),"junction").then(()=>true,()=>false)){
    await rejected(client,"list_local_experiment_artifacts",read(linkPath));
    await rejected(client,"read_local_experiment_artifact",read(linkPath+"/outside.txt"));
    assert.ok(!(await call(client,"list_local_experiment_artifacts",read(folder))).entries.some(x=>x.name==="linked"));
    await unlink(join(project,linkPath));
  }
});

test("Direct writer records observed changes, excludes another writer and restores only an unchanged receipt", { skip: !fixtureCli || process.platform !== "win32" }, async t => {
  const {client,project,config,state}=await fixture(t,fixtureCli);
  const git=(...args)=>execFileSync(process.env.CODEX_BRIDGE_GIT || "git",args,{cwd:project,encoding:"utf8",stdio:"pipe"}).trim();
  await mkdir(join(project,"src"));
  const file=join(project,"src","direct.txt"),created=join(project,"src","created.txt");
  await writeFile(file,"Committed baseline\n");
  git("init","-b","main");
  git("config","user.name","Bridge Test");
  git("config","user.email","bridge@example.invalid");
  git("add","example.txt","src/direct.txt");
  git("commit","-m","Fixture");
  await writeFile(file,"User edit before the task\n");
  await writeFile(join(project,"example.txt"),"User staged change\n");
  git("add","example.txt");
  const configData=JSON.parse(await readFile(config,"utf8"));
  configData.codexProfiles.ivan={...binding("ivan"),enabled:true,readProjects:["demo"],editProjects:["demo"]};
  const ivanHome=join(state,"codex-profiles","ivan");
  await mkdir(ivanHome,{recursive:true});
  await writeFile(join(ivanHome,"auth.json"),"ivan-fixture@example.invalid");
  Object.assign(configData.projects[0],{trustedDeveloper:true,workflow:{branch:"main"},directDevelopment:{readOnly:true,writeRoots:["src"]}});
  await writeFile(config,JSON.stringify(configData));
  const args={projectId:"demo",executionMode:"direct",files:["src/direct.txt"],prompt:"Direct fixture cancel",profileId:"sonya"};
  const generated=join(project,"src",".local-output");
  await mkdir(generated);
  await writeFile(join(generated,"example.txt"),"Local artifact\n");
  const weights="src/.local-output/fixture.weights";
  await writeFile(join(project,weights),Buffer.from([0,41,0,42]));
  // RC30 visited this unrelated path and failed before inspecting either requested file.
  const unrelated=join(project,"src",".local-output","generated[1].tmp");
  await writeFile(unrelated,"Unrelated generated data");
  const insideSecret=join(project,"src",".local-output","protected.txt");
  await writeFile(insideSecret,"api_key=" + "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
  const goodInspection=await call(client,"inspect_direct_development",{projectId:"demo",files:[weights,"src/direct.txt","src/.local-output/protected.txt"]});
  assert.deepEqual(goodInspection.files.map(file=>file.available),[true,true,false]);
  assert.match(goodInspection.requestId,/^[0-9a-f-]{36}$/);
  const traceLog=(await readFile(join(state,"tool-requests.ndjson"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(traceLog.filter(row=>row.requestId===goodInspection.requestId).map(row=>row.event),["started","completed"]);
  await unlink(unrelated);
  await unlink(insideSecret);
  const owner=spawn(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),["-NoProfile","-NonInteractive","-Command",
    "$f=[IO.File]::Open($env:BRIDGE_TEST_LOCK_PATH,'Open','ReadWrite','None'); try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $f.Dispose() }"],
    {env:{...process.env,BRIDGE_TEST_LOCK_PATH:join(project,weights)},windowsHide:true});
  const ownerClosed=new Promise(resolve=>owner.once("close",resolve));
  try {
    let acknowledgement="";
    for await(const chunk of owner.stdout) {
      acknowledgement+=chunk;
      if(acknowledgement.includes("locked")) break;
    }
    assert.match(acknowledgement,/locked/);
    const inspection=await call(client,"inspect_direct_development",{projectId:"demo",files:["src/direct.txt",weights]});
    assert.deepEqual(inspection.files.map(file=>file.available),[true,false]);
  } finally { owner.stdin.end(); await ownerClosed; }
  const keyed={...args,idempotencyKey:"5cdd931a-0c55-43d9-a157-8a4c62415b97"};
  const [first,replayed]=await Promise.all([call(client,"start_task",keyed),call(client,"start_task",keyed)]);
  assert.equal(first.taskId,replayed.taskId);
  assert.notEqual(first.requestId,replayed.requestId);
  const conflict=await client.callTool({name:"start_task",arguments:{...keyed,prompt:"Different request"}});
  assert.equal(conflict.isError,true);
  assert.match(conflict.content[0].text,/requestId=/);
  const db=new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT COUNT(*) AS count FROM tasks").get().count,1); }
  finally { db.close(); }
  assert.ok([first.state,replayed.state].includes("running"));
  let wrote=false;
  for(let i=0;i<80;i++){
    if(await readFile(file,"utf8")==="Agent edit\n"){wrote=true;break;}
    await delay(50);
  }
  if (!wrote) assert.fail("Direct fixture did not write. " + taskDiagnostic(await call(client, "get_task_result", { taskId: first.taskId })));
  const blocked=await call(client,"start_task",{...args,files:[...args.files,weights],prompt:"Direct fixture write",profileId:"ivan"});
  assert.equal(blocked.state,"queued");
  assert.match(blocked.blockedBy,/direct writer/);
  await call(client,"cancel_task",{taskId:first.taskId});
  const stopped=await completed(client,first.taskId);
  assert.equal(stopped.state, "cancelled", taskDiagnostic(stopped));
  assert.equal((await call(client,"start_task",keyed)).state,"cancelled");
  assert.equal(stopped.directChanges.changedMainProject,true);
  const {review}=await call(client,"get_diff",{taskId:first.taskId});
  assert.equal(review.files.length,2);
  assert.match(review.patch,/-User edit before the task/);
  assert.equal(review.applicable,false);
  const recovery={taskId:first.taskId,checkpointChecksum:review.checkpointChecksum};
  assert.equal((await call(client,"recover_direct_task",recovery)).status,"preview");
  await writeFile(file,"Parallel user work\n");
  await rejected(client,"recover_direct_task",{...recovery,previewOnly:false});
  assert.equal(await readFile(file,"utf8"),"Parallel user work\n");
  await writeFile(file,"Agent edit\n");
  assert.equal((await call(client,"recover_direct_task",{...recovery,previewOnly:false})).status,"restored");
  assert.equal(await readFile(file,"utf8"),"User edit before the task\n");
  await assert.rejects(readFile(created),{code:"ENOENT"});
  assert.equal(git("show",":example.txt"),"User staged change");
  const retry=await call(client,"start_task",{taskId:blocked.taskId});
  const completedWrite=await completed(client,retry.taskId);
  assert.equal(completedWrite.state,"completed");
  assert.equal(completedWrite.profileId,"ivan");
  assert.notEqual(completedWrite.result.accountIdentity.actualAccountFingerprint,stopped.result.accountIdentity.actualAccountFingerprint);
  await writeFile(join(project,"src","user-added.txt"),"New owner source after the turn\n");
  const resumed=await call(client,"send_feedback",{taskId:retry.taskId,executionMode:"direct",prompt:"Direct fixture inspect new"});
  const continued=await completed(client,resumed.taskId);
  assert.equal(continued.result.answer,"New owner source after the turn");
  assert.equal(continued.result.sessionId,completedWrite.result.sessionId);
  assert.equal(continued.directChanges.changedMainProject,false);
  await writeFile(file,"Owner baseline for another task\n");
  const interrupted=await call(client,"start_task",args);
  for(let i=0;i<80 && await readFile(file,"utf8")!=="Agent edit\n";i++) await delay(50);
  assert.equal(await readFile(file,"utf8"),"Agent edit\n");
  await mkdir(join(project,"src",".unexpected-output"));
  await writeFile(join(project,"src",".unexpected-output","result.dat"),Buffer.from([0,20,42]));
  await call(client,"cancel_task",{taskId:interrupted.taskId});
  const partial=await completed(client,interrupted.taskId);
  assert.equal(partial.state,"cancelled");
  assert.equal(partial.checkpoint.changedFileCount,1);
  assert.deepEqual(partial.checkpoint.omissions.map(x=>[x.path,x.reason]),[["src/.unexpected-output/result.dat","opaque_file_changed"]]);
  assert.equal(partial.directChanges.recoveryAllowed,false);
  await rejected(client,"recover_direct_task",{taskId:interrupted.taskId,checkpointChecksum:partial.checkpoint.checksum});
  const afterArtifact=await call(client,"start_task",{...args,profileId:"ivan",prompt:"Direct fixture write"});
  assert.equal((await completed(client,afterArtifact.taskId)).state,"completed");
});


test("native text flows through MCP patches, build snapshots and integration with protected vendor roots", async t => {
  const {client,project,config}=await fixture(t,"");
  const projectId="demo", locked="reference/cam05/1.0.0";
  const native={
    "native/kernel.c":"int kernel(void) { return 1; }\n",
    "native/api.h":"int kernel(void);\n",
    "native/entry.cpp":"int entry() { return 1; }\n",
    "native/api.hpp":"int entry();\n",
    "native/helper.cc":"int helper() { return 2; }\n",
    "native/fragment.inc":"int fragment() { return 7; }\n",
    "native/toolchain.cmake":"set(CMAKE_CXX_STANDARD 17)\n",
    "CMakeLists.txt":"cmake_minimum_required(VERSION 3.20)\n",
    "SHA256SUMS":"a".repeat(64)+"  native/kernel.c\n",
    [locked+"/contract/cam05_core_v1.h"]:"int reference(void);\n",
    [locked+"/native/strips.c"]:"int reference(void) { return 5; }\n",
    [locked+"/SHA256SUMS"]:"a".repeat(64)+"  native/strips.c\n",
  };
  if(process.env.BRIDGE_CAM05_REFERENCE) {
    for(const path of Object.keys(native).filter(p=>p.startsWith(locked+"/"))) {
      native[path]=await readFile(join(process.env.BRIDGE_CAM05_REFERENCE,path.slice(locked.length+1)),"utf8");
    }
  }
  for(const [path,content] of Object.entries(native)) {
    await mkdir(dirname(join(project,path)),{recursive:true});
    await writeFile(join(project,path),content);
  }
  const git=(...args)=>execFileSync(process.env.CODEX_BRIDGE_GIT||"git",args,{cwd:project,encoding:"utf8",stdio:"pipe"}).trim();
  git("init","-b","main");
  git("config","core.autocrlf","false");
  git("config","user.name","Bridge Fixture");
  git("config","user.email","bridge@example.invalid");
  git("add","--","example.txt",...Object.keys(native));
  git("commit","-m","Initial native fixture");
  const expectedHead=git("rev-parse","HEAD");
  const policy=JSON.parse(await readFile(config,"utf8"));
  const engine=process.env.CODEX_BRIDGE_TEST_CHECK_ENGINE;
  if(engine)policy.buildRunner={dockerExecutable:engine};
  const p=policy.projects[0];
  Object.assign(p,{trustedDeveloper:true,freedomMode:{fileBytes:256*1024},readRoots:["native","reference"],readOnlyRoots:[locked],
    workflow:{branch:"main"},buildRunner:{imageId:"sha256:"+"a".repeat(64),
      inputs:["example.txt","CMakeLists.txt","SHA256SUMS"],workspaceSourceRoots:["native","reference"]}});
  p.directEngineering.localChecks=[{id:"web-build",recipe:"web-build",instructions:"Snapshot only",timeoutSeconds:null}];
  await writeFile(config,JSON.stringify(policy));
  const result=await call(client,"read_project_files",{projectId,files:Object.keys(native)});
  assert.deepEqual(result.errors,[]);
  for(const {path,text} of result.files) assert.equal(text,native[path],path);
  for(const path of Object.keys(native).filter(p=>p.startsWith(locked+"/"))) {
    const readonly=await call(client,"create_workspace",{projectId,files:[path]});
    assert.equal(readonly.files[0].readOnly,true);
  }
  const {workspaceId}=await call(client,"create_workspace",{projectId,scope:["native","CMakeLists.txt","SHA256SUMS"]});
  const args={workspaceId,baseRevision:0,description:"Add native sources",reason:"Regression"};
  const created={"native/new/solver.cxx":"int solve() { return 42; }\n","native/new/solver.hh":"int solve();\n","native/new/detail.inc":"int detail() { return 42; }\n"};
  const denied=[
    {path:locked+"/new.cpp",content:"int denied;\n"},
    {path:locked+"/new.inc",content:"int denied;\n"},
    {path:"native/.env.inc",content:"int denied;\n"},
    {path:"native/secret/fragment.inc",content:"int denied;\n"},
    {path:"native/.env.cpp",content:"int denied;\n"},
    {path:"../outside.cpp",content:"int denied;\n"},
    {path:"native/key.cc",content:'const char *password = "sensitive-owner-value-407";\n'},
    {path:"native/key.inc",content:'const char *password = "sensitive-owner-value-407";\n'},
    {path:"native/unquoted.cmake",content:"set(PASSWORD sensitive-owner-value-407)\n"},
    {path:"native/options.cmake",content:'set(PASSWORD "sensitive-owner-value-407")\n'},
  ];
  for(const change of denied) await rejected(client,"prepare_patch",{...args,changes:[change]});
  const oversized = await client.callTool({name:"prepare_patch",arguments:{...args,
    changes:[{path:"native/big.cpp",content:"x".repeat(256*1024+1)}]}});
  assert.equal(oversized.isError,true);
  assert.equal(oversized.structuredContent.diagnostic.observed,256*1024+1);
  assert.equal(oversized.structuredContent.diagnostic.limit,256*1024);
  const edit={[ "native/kernel.c" ]:"int kernel(void) { return 3; }\n",...created};
  const patch=await call(client,"prepare_patch",{...args,changes:Object.entries(edit).map(([path,content])=>({path,content}))});
  assert.equal((await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash})).revision,1);
  const diff=await call(client,"get_workspace_diff",{workspaceId});
  assert.match(diff.patch,/native\/new\/solver\.cxx/);
  assert.match(diff.patch,/native\/new\/detail\.inc/);
  if(engine){
    const run=await call(client,"run_project_checks",{workspaceId,revision:1,checkId:"web-build"});
    let check;
    do { check=await call(client,"wait_for_check",{checkRunId:run.checkRunId,timeoutMs:10000}); }
    while(["queued","running"].includes(check.status));
    const build=await call(client,"get_check_results",{checkRunId:run.checkRunId});
    assert.equal(build.status,"completed",JSON.stringify(build));
    const all={"example.txt":await readFile(join(project,"example.txt"),"utf8"),...native,...edit};
    const hash=content=>createHash("sha256").update(content).digest("hex");
    assert.equal(build.checkedSourceHash,hash(JSON.stringify(Object.keys(all).sort().map(path=>[path,hash(all[path])]))));
  }
  const applied=await call(client,"apply_workspace_to_project",{workspaceId,baseRevision:1,checksum:diff.checksum,
    expectedHead,description:"Apply native change in fixture",previewOnly:false});
  assert.equal(applied.status,"applied",JSON.stringify(applied));
  for(const [path,content] of Object.entries(edit))assert.equal(await readFile(join(project,path),"utf8"),content);
  for(const path of Object.keys(native).filter(p=>p.startsWith(locked+"/")))assert.equal(await readFile(join(project,path),"utf8"),native[path]);
  const gitPreview=await call(client,"preview_git_action",{projectId,action:{kind:"commit",expectedHead,paths:["native/new/detail.inc"],message:"Verify native include fragment"}});
  assert.ok(gitPreview.actionId);
  assert.equal((await call(client,"revert_project_operation",{operationId:applied.operationId,expectedHead})).status,"reverted");
  await assert.rejects(readFile(join(project,"native/new/solver.cxx")), {code:"ENOENT"});
  await assert.rejects(readFile(join(project,"native/new/detail.inc")), {code:"ENOENT"});
});

test("isolated native files are captured and imported without a predeclared path", {skip:!fixtureCli}, async t=>{
  const {client,config,project}=await fixture(t,fixtureCli);
  const projectId="demo";
  const settings=JSON.parse(await readFile(config,"utf8"));
  Object.assign(settings.projects[0],{trustedDeveloper:true,freedomMode:{}});
  await writeFile(config,JSON.stringify(settings));
  const files=["example.txt"];
  const {workspaceId}=await call(client,"create_workspace",{projectId,files});
  const task=await call(client,"start_task",{projectId,files,engineering:{workspaceId,baseRevision:0},
    prompt:"Fixture new native files"});
  const result=await completed(client,task.taskId);
  assert.equal(result.state,"completed",taskDiagnostic(result));
  assert.equal(result.checkpoint.complete,true);
  const diff=await call(client,"get_diff",{taskId:task.taskId});
  assert.deepEqual(diff.review.files.map(f=>f.path),["native/new/kernel.cxx","native/new/kernel.hh"]);
  const patch=await call(client,"prepare_codex_import",{taskId:task.taskId,checkpointChecksum:result.checkpoint.checksum});
  await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  const file=await call(client,"read_file_range",{projectId,workspaceId,path:"native/new/kernel.cxx",startLine:1,endLine:1});
  assert.equal(file.lines[0].text,"int native_answer() { return 42; }");
  await assert.rejects(readFile(join(project,"native/new/kernel.cxx")),{code:"ENOENT"});
});

test("read-only native dependencies preflight, reach isolated edits and never enter writable diffs", {skip:!fixtureCli}, async t=>{
  const {client,project,config,state,scratch}=await fixture(t,fixtureCli);
  await writeFile(join(scratch,"codex-home","quota-available.txt"),"");
  const projectId="demo", base="reference/cam05/1.0.0";
  const dependencies={[base+"/contract/api.h"]:"int reference(void);\n",
    [base+"/native/core.c"]:"int reference(void) { return 45; }\n",
    [base+"/SHA256SUMS"]:"a".repeat(64)+"  native/core.c\n"};
  for(const [path,text] of Object.entries(dependencies)){
    await mkdir(dirname(join(project,path)),{recursive:true});
    await writeFile(join(project,path),text);
  }
  const policy=JSON.parse(await readFile(config,"utf8"));
  Object.assign(policy.projects[0],{trustedDeveloper:true,freedomMode:{},readOnlyRoots:[base]});
  await writeFile(config,JSON.stringify(policy));
  const requirements={files:Object.keys(dependencies).map(path=>({path,required:true})),tools:[]};
  const files=["example.txt"];
  const proof=await call(client,"preflight_task",{projectId,files,requirements});
  assert.equal(proof.ready,true,JSON.stringify(proof.blockers));
  assert.deepEqual(proof.readOnlyInputs,Object.keys(dependencies));
  assert.equal(proof.modelInvoked,false);
  const seeded=await call(client,"create_workspace",{projectId,files:[...files,...Object.keys(dependencies)]});
  assert.equal(seeded.files.filter(f=>f.readOnly).length,3);
  assert.equal((await call(client,"read_file_content",{projectId,workspaceId:seeded.workspaceId,path:Object.keys(dependencies)[0]})).text,
    dependencies[Object.keys(dependencies)[0]]);
  await rejected(client,"prepare_patch",{workspaceId:seeded.workspaceId,baseRevision:0,description:"Denied",reason:"Fixture",
    changes:[{path:Object.keys(dependencies)[0],content:null}]});
  const older=await call(client,"create_workspace",{projectId,files});
  const engineering={workspaceId:older.workspaceId,baseRevision:0};
  const explicit=await call(client,"preflight_task",{projectId,files:[...files,...Object.keys(dependencies)],engineering});
  assert.equal(explicit.ready,true,JSON.stringify(explicit.blockers));
  const started=await call(client,"start_task",{projectId,files,engineering,requirements,prompt:"Write:42"});
  const result=await completed(client,started.taskId,24000);
  assert.equal(result.state,"completed",taskDiagnostic(result));
  assert.equal(result.checkpoint.complete,true);
  for(const [path,text] of Object.entries(dependencies)) {
    assert.equal(await readFile(join(state,"workspaces",started.taskId,"work",path),"utf8"),text);
  }
  assert.deepEqual((await call(client,"get_diff",{taskId:started.taskId})).review.files.map(f=>f.path),["example.txt"]);
  const imported=await call(client,"prepare_codex_import",{taskId:started.taskId,checkpointChecksum:result.checkpoint.checksum});
  await call(client,"apply_patch",{patchId:imported.patchId,approvalHash:imported.approvalHash});
  const tampered=await call(client,"start_task",{projectId,files,requirements,prompt:"Fixture tamper read-only dependency"});
  const rejectedChange=await completed(client,tampered.taskId,24000);
  assert.equal(rejectedChange.checkpoint.complete,false);
  assert.equal(rejectedChange.checkpoint.omissions[0].reason,"read_only_dependency_changed");
  const blocked=await client.callTool({name:"prepare_codex_import",arguments:{taskId:tampered.taskId,checkpointChecksum:rejectedChange.checkpoint.checksum,
    target:{workspaceId:older.workspaceId,baseRevision:1}}});
  assert.equal(blocked.isError,true);
  assert.equal(blocked.structuredContent.code,"CHECKPOINT_INCOMPLETE");
  for(const [path,text] of Object.entries(dependencies)) assert.equal(await readFile(join(project,path),"utf8"),text);
});

test("declared isolated C++ output is probed, captured and imported without changing references", {skip:!fixtureCli}, async t => {
  const {client,project,config,state,scratch} = await fixture(t,fixtureCli);
  await writeFile(join(scratch,"codex-home","quota-available.txt"),"");
  const projectId = "demo", reference = "ports/reference/api.hpp", output = "ports/cam05-core";
  const referenceText = "int original();\n";
  await mkdir(join(project,"ports/reference"),{recursive:true});
  await writeFile(join(project,reference),referenceText);
  await writeFile(join(project,"deny-output-probe.txt"),"Fixture only\n");
  const settings = JSON.parse(await readFile(config,"utf8"));
  const policy = settings.projects[0];
  Object.assign(policy,{freedomMode:{},readOnlyRoots:["ports/reference"],isolatedOutputRoots:[output]});
  const save = () => writeFile(config,JSON.stringify(settings));
  await save();
  const input = {projectId,files:[reference],outputRoots:[output]};
  const report = await call(client,"preflight_task",input);
  assert.equal(report.ready,true,JSON.stringify(report.blockers));
  assert.equal(report.outputAccess,"verified");
  assert.deepEqual(report.readOnlyInputs,[reference]);
  assert.deepEqual(report.writableFiles,[]);
  const ask = await call(client,"preflight_task",{projectId,kind:"ask",files:[reference]});
  assert.equal(ask.ready,true,JSON.stringify(ask.blockers));
  const denied = {...input,files:[reference,"deny-output-probe.txt"]};
  for (const name of ["preflight_task","start_task"]) {
    const report = await call(client,name,{...denied,...(name === "start_task" && {prompt:"Denied probe"})});
    assert.equal(report.ready,false);
    assert.equal(report.modelInvoked,false);
    assert.equal(report.account,null);
    assert.equal(report.outputAccess,"unverified");
    assert.equal(report.blockers[0].type,"output_root_unavailable");
    assert.equal(report.taskId,undefined);
  }
  const db = new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT count(*) AS total FROM tasks").get().total,0); }
  finally { db.close(); }
  const noOp = await call(client,"start_task",{...input,prompt:"Fixture no changes"});
  const untouched = await completed(client,noOp.taskId,24000);
  assert.equal(untouched.state,"completed",taskDiagnostic(untouched));
  assert.equal(untouched.checkpoint.complete,true);
  assert.equal(untouched.checkpoint.changedFileCount,0);
  assert.equal((await call(client,"get_task_status",{taskId:noOp.taskId})).integrationReady,false);

  const {workspaceId} = await call(client,"create_workspace",{projectId,files:["example.txt",reference]});
  const task = await call(client,"start_task",{...input,prompt:"Fixture scoped C++ output"});
  const result = await completed(client,task.taskId,24000);
  assert.equal(result.state,"completed",taskDiagnostic(result));
  assert.equal(result.checkpoint.complete,true);
  assert.equal(result.checkpoint.changedFileCount,2);
  assert.equal((await call(client,"get_task_status",{taskId:task.taskId})).integrationReady,true);
  assert.deepEqual((await call(client,"get_diff",{taskId:task.taskId})).review.files.map(f => f.path),
    [output + "/core.cpp",output + "/core.hpp"]);
  assert.equal(await readFile(join(state,"workspaces",task.taskId,"work",reference),"utf8"),referenceText);
  const importArgs = {taskId:task.taskId,checkpointChecksum:result.checkpoint.checksum,target:{workspaceId,baseRevision:0}};
  await rejected(client,"prepare_codex_import",{...importArgs,target:{workspaceId,baseRevision:1}});
  await mkdir(join(project,output));
  await writeFile(join(project,output,"core.cpp"),"int conflict;\n");
  await rejected(client,"prepare_codex_import",importArgs);
  await unlink(join(project,output,"core.cpp"));
  const patch = await call(client,"prepare_codex_import",importArgs);
  policy.isolatedOutputRoots = [];
  await save();
  await rejected(client,"prepare_codex_import",importArgs);
  await rejected(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  policy.isolatedOutputRoots = [output];
  await save();
  await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  for (const [path,text] of [[reference,referenceText],[output + "/core.cpp","int scoped_answer() { return 45; }\n"],
      [output + "/core.hpp","int scoped_answer();\n"]]) {
    assert.equal((await call(client,"read_file_content",{projectId,workspaceId,path})).text,text);
  }
  assert.equal(await readFile(join(project,reference),"utf8"),referenceText);
  await assert.rejects(readFile(join(project,output,"core.cpp")),{code:"ENOENT"});
  const stray = await call(client,"start_task",{...input,prompt:"Fixture scoped output with stray file"});
  const partial = await completed(client,stray.taskId,24000);
  assert.equal(partial.checkpoint.complete,false);
  assert.equal(partial.checkpoint.omissions[0].path,"ports/stray.cpp");
});

test("enabling project engineering preserves old checkpoints with backup and diary source inputs", {skip:!fixtureCli}, async t => {
  const {client,project,config} = await fixture(t,fixtureCli);
  const projectId = "demo", files = ["example.txt","drive-backup.ts","DiaryNotesSheet.tsx"];
  for (const path of files.slice(1)) await writeFile(join(project,path),"export const available = true;\n");
  const settings = JSON.parse(await readFile(config,"utf8"));
  const policy = settings.projects[0];
  policy.trustedDeveloper = true;
  policy.files.push(...files.slice(1));
  await writeFile(config,JSON.stringify(settings));
  const task = await call(client,"start_task",{projectId,files,prompt:"Write:42"});
  const result = await completed(client,task.taskId,24000);
  assert.equal(result.state,"completed",taskDiagnostic(result));
  assert.equal(result.checkpoint.complete,true);

  policy.freedomMode = {projectEngineering:true};
  await writeFile(config,JSON.stringify(settings));
  assert.deepEqual((await call(client,"get_diff",{taskId:task.taskId})).review.files.map(f=>f.path),["example.txt"]);
  const omissions = await call(client,"get_task_checkpoint_omissions",{taskId:task.taskId});
  assert.equal(omissions.omitted,0);
  for (const path of files.slice(1)) {
    assert.equal((await call(client,"read_file_content",{projectId,path})).text,"export const available = true;\n");
  }
  for (const path of ["drive-backup.json","DiaryNotes.csv","private/drive-backup.ts","backup/ordinary.ts","credential-backup.ts"]) {
    await mkdir(dirname(join(project,path)),{recursive:true});
    await writeFile(join(project,path),"Synthetic private data\n");
    await rejected(client,"read_file_content",{projectId,path});
    await rejected(client,"create_workspace",{projectId,files:[path]});
  }
  const protectedSource = "backup-key.ts";
  const fakeValue = ["ghp_","Z9".repeat(18)].join("");
  await writeFile(join(project,protectedSource),`export const token = "${fakeValue}";\n`);
  const redacted = await call(client,"read_file_content",{projectId,path:protectedSource});
  assert.ok(!redacted.text.includes(fakeValue));
  await rejected(client,"create_workspace",{projectId,files:[protectedSource]});
  const {workspaceId} = await call(client,"create_workspace",{projectId,files});
  const patch = await call(client,"prepare_codex_import",{taskId:task.taskId,checkpointChecksum:result.checkpoint.checksum,
    target:{workspaceId,baseRevision:0}});
  await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  assert.match((await call(client,"read_file_content",{projectId,workspaceId,path:files[0]})).text,/Bridge fixture 42/);
});

test("project engineering captures and imports new text formats, edits and deletions with readonly CAM-05 input", {skip:!fixtureCli}, async t => {
  const {client,project,config,state,scratch} = await fixture(t,fixtureCli);
  await writeFile(join(scratch,"codex-home","quota-available.txt"),"");
  const projectId = "demo", referenceRoot = "vision-lab/reference/cam05/1.0.0";
  const reference = referenceRoot + "/api.hpp", output = "vision-lab/ports/cam05-core";
  const engine = "engineering/engine.zig", obsolete = "engineering/obsolete.variant";
  const referenceText = "int reference();\n";
  await mkdir(join(project,referenceRoot),{recursive:true});
  await mkdir(join(project,"engineering"));
  await writeFile(join(project,reference),referenceText);
  await writeFile(join(project,engine),"pub const answer = 0;\n");
  await writeFile(join(project,obsolete),"Retired source\n");
  const configValue = JSON.parse(await readFile(config,"utf8"));
  const policy = configValue.projects[0];
  Object.assign(policy,{trustedDeveloper:true,freedomMode:{projectEngineering:true},readOnlyRoots:[referenceRoot],
    directEngineering:{allowCreate:false,allowDelete:false}});
  const save = () => writeFile(config,JSON.stringify(configValue));
  await save();
  const input = {projectId,files:[reference,engine,obsolete],outputRoots:[output,"engineering"]};
  await rejected(client,"start_task",{...input,projectId:"read-only",prompt:"Unauthorized"});
  const unauthorized = await call(client,"preflight_task",{...input,profileId:"ivan"});
  assert.equal(unauthorized.modelInvoked,false);
  assert.equal(unauthorized.ready,false);
  assert.deepEqual(unauthorized.blockers.map(b => b.type),["account_or_model_unavailable"]);
  const report = await call(client,"preflight_task",input);
  assert.equal(report.ready,true,JSON.stringify(report.blockers));
  assert.equal(report.outputAccess,"verified");
  assert.deepEqual(report.readOnlyInputs,[reference]);
  assert.deepEqual(report.writableFiles,[engine,obsolete]);
  const ask = await call(client,"preflight_task",{projectId,kind:"ask",files:[reference,engine]});
  assert.equal(ask.ready,true,JSON.stringify(ask.blockers));
  await rejected(client,"read_file_content",{projectId,path:"credential-sample.txt"});
  const noOp = await call(client,"start_task",{projectId,files:[engine],prompt:"Fixture no changes"});
  const unchanged = await completed(client,noOp.taskId,24000);
  assert.equal(unchanged.state,"completed",taskDiagnostic(unchanged));
  assert.equal(unchanged.checkpoint.complete,true);
  assert.equal(unchanged.checkpoint.changedFileCount,0);
  const {workspaceId} = await call(client,"create_workspace",{projectId,files:input.files});
  const task = await call(client,"start_task",{...input,prompt:"Fixture project engineering output"});
  const result = await completed(client,task.taskId,24000);
  assert.equal(result.state,"completed",taskDiagnostic(result));
  assert.equal(result.checkpoint.complete,true,JSON.stringify(result.checkpoint.omissions));
  assert.equal(result.checkpoint.changedFileCount,6);
  assert.equal((await call(client,"get_task_status",{taskId:task.taskId})).integrationReady,true);
  const imports = {taskId:task.taskId,checkpointChecksum:result.checkpoint.checksum,target:{workspaceId,baseRevision:0}};
  const patch = await call(client,"prepare_codex_import",imports);
  policy.freedomMode.projectEngineering = false;
  await save();
  await rejected(client,"prepare_codex_import",imports);
  await rejected(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  policy.freedomMode.projectEngineering = true;
  await save();
  await call(client,"apply_patch",{patchId:patch.patchId,approvalHash:patch.approvalHash});
  const read = path => call(client,"read_file_content",{projectId,workspaceId,path});
  assert.equal((await read(reference)).text,referenceText);
  assert.equal((await read(engine)).text,"pub const answer = 45;\n");
  assert.equal((await read(output + "/core.cpp")).text,"int project_answer() { return 45; }\n");
  assert.equal((await read(output + "/core.hpp")).text,"int project_answer();\n");
  assert.equal((await read(output + "/CMakeLists.txt")).text,"add_library(cam05-core core.cpp)\n");
  assert.equal((await read(output + "/Buildfile")).text,"build cam05-core\n");
  await rejected(client,"read_file_content",{projectId,workspaceId,path:obsolete});
  assert.equal(await readFile(join(state,"workspaces",task.taskId,"work",reference),"utf8"),referenceText);
  assert.equal(await readFile(join(project,reference),"utf8"),referenceText);
  await assert.rejects(readFile(join(project,output,"core.cpp")),{code:"ENOENT"});

  const unsafe = await call(client,"start_task",{projectId,files:[reference],outputRoots:[output],
    prompt:"Fixture protected engineering output"});
  const partial = await completed(client,unsafe.taskId,24000);
  assert.equal(partial.checkpoint.complete,false);
  assert.equal(partial.checkpoint.changedFileCount,0);
  assert.deepEqual(partial.checkpoint.omissions.map(item => item.reason).sort(),
    ["binary_file","protected_path","read_only_dependency_changed","secret_detected"]);
});

for (const projectEngineering of [false,true]) test("a queued isolated output grant is revalidated before the model turn (" +
    (projectEngineering ? "project engineering" : "narrow") + ")", {skip:!fixtureCli}, async t => {
  const {client,project,config} = await fixture(t,fixtureCli);
  const settings = JSON.parse(await readFile(config,"utf8"));
  settings.taskParallelism = 1;
  const policy = settings.projects[0];
  const output = "ports/cam05-core", reference = "reference.hpp";
  Object.assign(policy,{trustedDeveloper:projectEngineering,freedomMode:{projectEngineering},readOnlyFiles:[reference],
    isolatedOutputRoots:projectEngineering ? [] : [output]});
  await writeFile(join(project,reference),"int reference();\n");
  const save = () => writeFile(config,JSON.stringify(settings));
  await save();
  const first = await call(client,"start_task",{projectId:"demo",files:["example.txt"],prompt:"Sleep"});
  const queued = await call(client,"start_task",{projectId:"demo",files:[reference],outputRoots:[output],prompt:"Fixture scoped C++ output"});
  assert.equal(queued.state,"queued");
  policy.freedomMode.projectEngineering = false;
  policy.isolatedOutputRoots = [];
  await save();
  const retry = await call(client,"start_task",{taskId:queued.taskId});
  assert.equal(retry.ready,false);
  assert.equal(retry.modelInvoked,false);
  assert.equal(retry.blockers[0].type,"output_root_denied");
  await call(client,"cancel_task",{taskId:queued.taskId});
  await completed(client,first.taskId,40000);
});

const realMxcOutputCli = process.env.CODEX_BRIDGE_REAL_MXC_OUTPUT_CLI;
test("real Windows MXC verifies output creation and protected-file and ancestor restrictions without a model",
  {skip:process.platform !== "win32" || !realMxcOutputCli ? "Optional capability: disposable real Windows MXC runner" : false}, async t => {
    assert.ok(isAbsolute(realMxcOutputCli));
    const {client,project,config} = await fixture(t,realMxcOutputCli);
    const settings = JSON.parse(await readFile(config,"utf8"));
    const reference = "vision/reference/api.hpp", output = "vision/ports/core";
    await mkdir(join(project,"vision/reference"),{recursive:true});
    await writeFile(join(project,reference),"int reference();\n");
    Object.assign(settings.projects[0],{trustedDeveloper:true,freedomMode:{projectEngineering:true},readOnlyRoots:["vision/reference"]});
    await writeFile(config,JSON.stringify(settings));
    // This profile is disabled in the disposable fixture, so the verified probe cannot reach account discovery.
    const report = await call(client,"preflight_task",{projectId:"demo",profileId:"ivan",files:[reference],outputRoots:[output]});
    assert.equal(report.outputAccess,"verified",JSON.stringify(report.blockers));
    assert.equal(report.modelInvoked,false);
    assert.deepEqual(report.blockers.map(b => b.type),["account_or_model_unavailable"]);
    assert.equal(await readFile(join(project,reference),"utf8"),"int reference();\n");
  });

test("the pinned Windows launcher accepts a large exact isolated write scope",
  {skip:process.platform !== "win32" || !fixtureCli || !process.env.BRIDGE_TEST_NATIVE_JOB_PIN}, async t => {
    const {client,project,config,state,scratch} = await fixture(t,fixtureCli);
    await writeFile(join(scratch,"codex-home","quota-available.txt"),"");
    const settings = JSON.parse(await readFile(config,"utf8"));
    const projectSettings = settings.projects[0];
    const files = ["example.txt",...Array.from({length:418},(_,i) =>
      "synthetic/ordinary-source-file-" + String(i).padStart(3,"0") + ".ts")];
    Object.assign(projectSettings,{files:["example.txt"],readRoots:["synthetic"],trustedDeveloper:true,freedomMode:{projectEngineering:true}});
    await writeFile(config,JSON.stringify(settings));
    await mkdir(join(project,"synthetic"));
    await Promise.all(files.slice(1).map(path => writeFile(join(project,path),"export const marker = 1;\n")));
    const task = await call(client,"start_task",{projectId:"demo",files,prompt:"Write:42"});
    assert.ok(task.taskId,JSON.stringify(task.blockers));
    const result = await completed(client,task.taskId,60_000);
    assert.equal(result.state,"completed",taskDiagnostic(result));
    assert.equal(result.checkpoint.complete,true);
    assert.equal(await readFile(join(state,"workspaces",task.taskId,"work","example.txt"),"utf8"),"Bridge fixture 42\n");
    assert.equal(await readFile(join(project,"example.txt"),"utf8"),"Bridge fixture 37\n");
  });
