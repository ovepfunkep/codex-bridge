import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("project scope rejects a protected value before creating a task for either account", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-preflight-"));
  const root = join(directory, "project"), state = join(directory, "state"), config = join(directory, "projects.json");
  await mkdir(root);
  const value = ["ghp_", "ABCDEFGHIJKLMNOPQRST"].join("");
  const path = "synthetic.cs";
  await writeFile(join(root,path), 'class Probe { string Value = "' + value + '"; }\n');
  execFileSync(process.env.CODEX_BRIDGE_GIT || "git", ["init","-b","main"], {cwd:root,stdio:"pipe"});
  const profiles = Object.fromEntries(["ivan","sonya"].map(id => [id, {enabled:true,readProjects:["demo"],editProjects:["demo"]}]));
  await writeFile(config, JSON.stringify({codexProfiles:profiles,projects:[
    {id:"demo",label:"Demo",root,files:[path],allowTasks:true,trustedDeveloper:true,freedomMode:{}},
  ]}));
  const entry = fileURLToPath(new URL("../plugins/codex-bridge/dist/index.mjs",import.meta.url));
  const client = new Client({name:"scope-preflight-test",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],
    env:{...process.env,CODEX_BRIDGE_STATE:state,CODEX_BRIDGE_CONFIG:config,CODEX_BRIDGE_CLI:join(directory,"never-start.exe")}}));
  t.after(() => client.close());
  for (const profileId of ["ivan","sonya"]) {
    const args = {projectId:"demo",scope:"project",profileId};
    for (const name of ["preflight_task","start_task"]) {
      const reply = await client.callTool({name, arguments:name === "start_task" ? {...args,prompt:"Synthetic edit"} : args});
      assert.equal(reply.isError, undefined, reply.content[0]?.text);
      const report = reply.structuredContent;
      assert.equal(report.ready,false);
      assert.equal(report.modelInvoked,false);
      assert.equal(report.taskId,undefined);
      assert.equal(report.blockers[0].type,"secret_detected");
      assert.deepEqual(report.blockers[0].diagnostic,{code:"secret_detected",rule:"provider_token",confidence:"confirmed",
        path,line:1,column:31});
      assert.ok(!JSON.stringify(reply).includes(value));
    }
  }
  const db = new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT count(*) AS total FROM tasks").get().total,0); }
  finally { db.close(); }
});

test("isolated edit scope blocks readonly-only and invalid output requests before creating a task", async t => {
  const fixtureTemp = process.env.BRIDGE_TEST_REQUIRE_FIXTURES === "1"
    ? fileURLToPath(new URL("../bridge-runtime/temp",import.meta.url)) : tmpdir();
  const directory = await mkdtemp(join(fixtureTemp,"bridge-output-preflight-"));
  const root = join(directory,"project"), state = join(directory,"state"), config = join(directory,"projects.json");
  const reference = "vision-lab/reference/cam05/1.0.0";
  const output = "vision-lab/ports/cam05-core";
  const files = ["AGENTS.md",...Array.from({length:27},(_,i) => reference + "/source-" + i + ".hpp")];
  await mkdir(join(root,reference),{recursive:true});
  await mkdir(join(root,"vision-lab/ports"),{recursive:true});
  await mkdir(join(root,"vision-lab/ports/Canonical"));
  await writeFile(join(root,"vision-lab/ports/file"),"ordinary file");
  await writeFile(join(root,"vision-lab/ports/locked.txt"),"Protected sibling");
  for (const path of files) await writeFile(join(root,path),"Synthetic reference\n");
  await writeFile(join(root,"editable.txt"),"Editable\n");
  const project = {id:"demo",label:"Demo",root,files:["editable.txt"],readOnlyFiles:["AGENTS.md","vision-lab/ports/locked.txt"],
    readOnlyRoots:[reference],readRoots:["vision-lab"],allowTasks:true,freedomMode:{}, directEngineering:{allowCreate:true},
    directDevelopment:{writeRoots:[output]}};
  const save = () => writeFile(config,JSON.stringify({projects:[project]}));
  await save();
  const entry = fileURLToPath(new URL("../plugins/codex-bridge/dist/index.mjs",import.meta.url));
  const client = new Client({name:"output-preflight-test",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],
    env:{...process.env,CODEX_BRIDGE_STATE:state,CODEX_BRIDGE_CONFIG:config,CODEX_BRIDGE_CLI:join(directory,"never-start.exe")}}));
  t.after(() => client.close());
  const both = async (input,type) => {
    for (const name of ["preflight_task","start_task"]) {
      const args = {projectId:"demo",...input,...(name === "start_task" && {prompt:"Generate C++ in " + output})};
      const reply = await client.callTool({name,arguments:args});
      assert.equal(reply.isError,undefined,reply.content[0]?.text);
      const report = reply.structuredContent;
      assert.equal(report.ready,false);
      assert.equal(report.modelInvoked,false);
      assert.equal(report.taskId,undefined);
      assert.equal(report.account,null);
      assert.equal(report.model,null);
      assert.deepEqual(report.blockers.map(b => b.type),[type],JSON.stringify(report));
      assert.deepEqual(report.readOnlyInputs,input.files.filter(path => files.includes(path)));
    }
  };
  await both({files},"editable_scope_required");
  await both({files,requirements:{files:files.map(path => ({path,required:true}))}},"editable_scope_required");
  const selected = ["editable.txt",...files];
  await both({files:["editable.txt"],scope:["editable.txt"],engineering:{workspaceId:randomUUID(),baseRevision:1}},"conflicting_selection");
  await both({files:selected,outputRoots:[output]},"output_root_denied");
  project.isolatedOutputRoots = ["vision-lab"];
  await save();
  for (const path of ["outside", reference, reference + "/nested", "vision-lab/reference", "vision-lab/ports",
    "vision-lab/ports/../outside", "C:/outside", "vision-lab/ports/out.", "vision-lab/ports/CON", "vision-lab/ports/out[1]"]) {
    await both({files:selected,outputRoots:[path]},"output_root_denied");
  }
  await both({files:selected,outputRoots:[output,output.toUpperCase()]},"output_root_denied");
  await both({files:selected,outputRoots:[output,output + "/sub"]},"output_root_denied");
  for (const path of ["vision-lab/ports/canonical/new", "vision-lab/ports/file/new"])
    await both({files:selected,outputRoots:[path]},"output_root_unavailable");
  if (await symlink(join(root,reference),join(root,"vision-lab/ports/linked"),process.platform === "win32" ? "junction" : "dir").then(() => true,error => {
    if (!["EPERM","EACCES"].includes(error.code)) throw error;
    t.diagnostic("Directory links are unavailable in this test environment.");
    return false;
  })) await both({files:selected,outputRoots:["vision-lab/ports/linked/new"]},"output_root_unavailable");
  project.trustedDeveloper = true;
  project.freedomMode.projectEngineering = true;
  project.isolatedOutputRoots = [];
  project.directEngineering = {allowCreate:false,allowDelete:false};
  project.archivedPaths = ["vision-lab/retired"];
  project.directDevelopment.excludedPaths = ["vision-lab/owner-excluded"];
  project.directDevelopment.readOnlyPaths = ["vision-lab/owner-reference"];
  await save();
  for (const path of [reference,"vision-lab/reference","vision-lab/ports","vision-lab/retired/new",
    "vision-lab/owner-excluded/new","vision-lab/owner-reference/new","vision-lab/private/new","vision-lab/credentials/new",
    "vision-lab/ports/CONIN$","../outside","C:/outside","vision-lab/ports/output~1"])
    await both({files:selected,outputRoots:[path]},"output_root_denied");
  // The trusted path is policy-eligible, but a missing executor still blocks before a task or model request.
  await both({files,outputRoots:[output]},"output_root_unavailable");
  const db = new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT count(*) AS total FROM tasks").get().total,0); }
  finally { db.close(); }
});

test("private replay preflight uses only pinned approvals and cannot start a task or ordinary check", async t => {
  const directory = await mkdtemp(join(tmpdir(), "bridge-private-preflight-"));
  const root = join(directory, "project"), state = join(directory, "state"), config = join(directory, "projects.json");
  const archive = join(state, "task-inputs");
  await mkdir(root);
  await mkdir(archive, {recursive:true});
  const path = "Vision.java", java = "final class Vision {}";
  await writeFile(join(root,path), java);
  const hash = data => createHash("sha256").update(data).digest("hex");
  const sourceHash = hash(JSON.stringify([[path, hash(java)]]));
  const checkId = "vision-replay", projectId = "synthetic-vision";
  const expires = Date.now() + 60_000;
  const jpeg = {inputId:randomUUID(), bytes:4, sha256:"a".repeat(64), expires};
  const json = Buffer.from('{"expected":true}');
  const expectations = {inputId:randomUUID(), bytes:json.length, sha256:hash(json), expires};
  const replay = {checkId, imageId:"sha256:" + "b".repeat(64), jdkVersion:"21.0.10+7",
    harnessSha256:"c".repeat(64), sourceHash, sourcePaths:[path], inputs:{jpeg, expectations}};
  const project = {id:projectId,label:"Synthetic Vision",root,files:[path],allowTasks:true,trustedDeveloper:true,
    buildRunner:{imageId:"sha256:" + "d".repeat(64), inputs:[path], privateJvmReplay:replay}};
  const settings = {projects:[project], buildRunner:{dockerExecutable:join(directory,"never-start.exe")}};
  await writeFile(config, JSON.stringify(settings));
  for (const [privateReplayRole, {inputId, ...pin}] of Object.entries(replay.inputs))
    await writeFile(join(archive,inputId + ".json"), JSON.stringify({...pin, projectId, privateReplayRole}));
  // Deliberately omit the JPEG payload. Preflight can inspect the pin without opening its data file.
  await writeFile(join(archive,expectations.inputId + ".data"), json);
  const entry = fileURLToPath(new URL("../plugins/codex-bridge/dist/index.mjs",import.meta.url));
  const client = new Client({name:"private-replay-test",version:"1"});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],
    env:{...process.env,CODEX_BRIDGE_STATE:state,CODEX_BRIDGE_CONFIG:config,CODEX_BRIDGE_CLI:join(directory,"never-start.exe")}}));
  t.after(() => client.close());
  const args = {projectId,files:[path],requirements:{registeredCheck:checkId},inputIds:[jpeg.inputId,expectations.inputId]};
  for (const name of ["preflight_task","start_task"]) {
    const reply = await client.callTool({name, arguments:name === "start_task" ? {...args,prompt:"Synthetic edit"} : args});
    assert.equal(reply.isError, undefined, reply.content[0]?.text);
    const report = reply.structuredContent;
    assert.equal(report.ready, false);
    assert.equal(report.modelInvoked, false);
    assert.equal(report.taskId, undefined);
    assert.deepEqual(report.inputs, []);
    assert.deepEqual(report.blockers.map(blocker => blocker.type), ["registered_check_unavailable"]);
    assert.equal(report.registeredCheck.executionVerified, false);
    assert.ok(!JSON.stringify(reply).includes(expectations.sha256));
  }
  const listing = await client.callTool({name:"list_project_checks",arguments:{projectId}});
  assert.equal(listing.structuredContent.checks[0].executorRegistered, false);
  assert.equal(listing.structuredContent.checks[0].backend, null);
  const run = await client.callTool({name:"run_project_checks",arguments:{projectId,checkId,expectedHead:"e".repeat(40)}});
  assert.equal(run.isError, true);
  assert.match(JSON.stringify(run.content), /no accepted private runner/);

  await writeFile(join(root,path), java + "\n");
  const stale = await client.callTool({name:"preflight_task",arguments:{...args,inputIds:[jpeg.inputId]}});
  assert.deepEqual(stale.structuredContent.blockers.map(blocker => blocker.type),
    ["registered_check_unavailable","private_replay_approvals_unavailable","private_replay_source_mismatch"]);

  delete project.buildRunner;
  await writeFile(config, JSON.stringify(settings));
  const ordinary = await client.callTool({name:"preflight_task",arguments:{projectId,files:[path],inputIds:[expectations.inputId]}});
  assert.deepEqual(ordinary.structuredContent.inputs, []);
  assert.equal(ordinary.structuredContent.blockers[0].type, "input_unavailable");
  const db = new DatabaseSync(join(state,"tasks.sqlite"),{readOnly:true});
  try { assert.equal(db.prepare("SELECT count(*) AS total FROM tasks").get().total,0); }
  finally { db.close(); }
});
