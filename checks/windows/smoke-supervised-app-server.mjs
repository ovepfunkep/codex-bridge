import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, copyFile, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSnapshot } from "../snapshot-build.mjs";

const [exe, expected] = process.argv.slice(2);
const digest = data => createHash("sha256").update(data).digest("hex");
assert.ok(isAbsolute(exe) && /^[a-f0-9]{64}$/.test(expected));
assert.equal(digest(await readFile(exe)),expected);
const owner = JSON.parse((await readFile(join(homedir(),".codex-bridge","projects.json"),"utf8")).replace(/^\uFEFF/,""));
const runner = owner.buildRunner.appServer;
assert.equal(digest(await readFile(runner.executable)),runner.checksum);
const acceptance = JSON.parse(await readFile("native-acceptance-artifacts.json","utf8"));
const dir = await mkdtemp(join(dirname(exe),"mxc-")), home = join(dir,"command-home"), config = join(dir,"projects.json");
await mkdir(home);
const proof=join(dir,"WindowsJobProof.exe");
await copyFile(exe,proof);
assert.equal(digest(await readFile(proof)),expected);
process.env.CODEX_BRIDGE_STATE = dir;
process.env.CODEX_BRIDGE_CONFIG = config;
await writeFile(config,JSON.stringify({projects:[],windowsJobSupervisor:{
  executable:acceptance.supervisor,checksum:acceptance.supervisorSha256,
}}),{flag:"wx"});
const addon = "plugins/codex-bridge/dist/windows-job-host.node";
assert.equal(digest(await readFile(addon)),acceptance.addonSha256);
const {outputFiles} = await buildSnapshot(["src/app-server.ts"],{
  write:false,define:{__filename:"import.meta.filename",__dirname:"import.meta.dirname",
    BRIDGE_WINDOWS_JOB_ADDON_SHA256:JSON.stringify(acceptance.addonSha256)},
  banner:{js:"import {createRequire as makeBridgeRequire} from 'node:module'; const require=makeBridgeRequire(import.meta.url);"},
});
const bundled = join(process.cwd(),"plugins","codex-bridge","dist","app-server-job-smoke.mjs");
await writeFile(bundled,outputFiles[0].contents);
const { AppServer } = await import(pathToFileURL(bundled).href);
const sandbox = '{":minimal"="read",'+JSON.stringify(dir.replaceAll("\\","/"))+'="write"}';
const signal = AbortSignal.timeout(35000);
const server = await AppServer.launch(dir,true,signal,{executable:runner.executable,home,settings:[
  "-c",'windows.sandbox="mxc"',"-c",'approval_policy="never"',"-c",'default_permissions="bridge_job_proof"',
  "-c","permissions.bridge_job_proof.filesystem="+sandbox,"-c","permissions.bridge_job_proof.network.enabled=false",
  "-c","mcp_servers={}","-c","plugins={}","-c","features.hooks=false",
]});
let execution;
try {
  await server.initialize();
  const readiness = await server.request("windowsSandbox/readiness",{});
  assert.equal(readiness.status,"ready");
  execution = await server.request("command/exec",{command:[proof],cwd:dir,timeoutMs:25000,
    env:{SystemRoot:process.env.SystemRoot,TEMP:dir,TMP:dir}});
  assert.equal(execution.exitCode,0,JSON.stringify(execution));
  assert.equal(execution.stdout.match(/^PASS /gm)?.length,5);
} finally {
  const shutdown = await server.close();
  assert.equal(shutdown.confirmed,true);
  console.log(JSON.stringify({runnerSha256:runner.checksum,proofSha256:expected,execution,shutdown},null,2));
}
