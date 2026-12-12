import assert from "node:assert/strict";
import {execFileSync, spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {dirname, isAbsolute, join, resolve} from "node:path";
import {createInterface} from "node:readline";
import {homedir} from "node:os";
import {createRequire} from "node:module";
import {setTimeout as delay} from "node:timers/promises";

const [exe, expected, probe, addonPath, addonDigest, supervisorPath, supervisorDigest] = process.argv.slice(2);
assert.ok(isAbsolute(exe) && /^[a-f0-9]{64}$/.test(expected));
assert.ok(probe === undefined || ["--check-synthetic-node-host","--check-native-handles"].includes(probe));
const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex");
assert.equal(await hash(exe),expected);
const owner = JSON.parse((await readFile(join(homedir(),".codex-bridge","projects.json"),"utf8")).replace(/^\uFEFF/,""));
const runner = owner.buildRunner.appServer;
assert.equal(await hash(runner.executable),runner.checksum);
const cwd = dirname(resolve(exe)), root = process.env.SystemRoot;
const path = cwd.replaceAll("\\","/");
const sandbox = '{":minimal"="read",'+JSON.stringify(path)+'="write"}';
const env = {SystemRoot:root,TEMP:cwd,TMP:cwd};
const child = spawn(runner.executable,["-c",'windows.sandbox="mxc"',"-c",'approval_policy="never"',
  "-c",'default_permissions="bridge_proof"',"-c","permissions.bridge_proof.filesystem="+sandbox,
  "-c","permissions.bridge_proof.network.enabled=false","-c","mcp_servers={}","-c","plugins={}",
  "-c","features.hooks=false","-c",'shell_environment_policy.inherit="none"',"-c","allow_login_shell=false",
  "app-server","--listen","stdio://"],{cwd,env:{...env,LOCALAPPDATA:process.env.LOCALAPPDATA,
    SystemDrive:process.env.SystemDrive,USERPROFILE:process.env.USERPROFILE,CODEX_HOME:cwd},windowsHide:true});
const lines = createInterface({input:child.stdout});
const pending = new Map(), frames = [];
child.stderr.resume();
child.stdin.on("error",()=>{});
lines.on("line",line=>{
  const message=JSON.parse(line);
  if(message.method==="command/exec/outputDelta")
    frames.push(Buffer.from(message.params.deltaBase64,"base64"));
  pending.get(message.id)?.(message);
});
let seq=0;
const rpc=(method,params)=>new Promise((resolve,reject)=>{
  const id=++seq;
  const timer=setTimeout(()=>{pending.delete(id);reject(Error(method+" timed out"));},35000);
  pending.set(id,message=>{
    clearTimeout(timer);
    pending.delete(id);
    if(message.error) reject(Error(JSON.stringify(message.error))); else resolve(message.result);
  });
  child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
});
try {
  await rpc("initialize",{clientInfo:{name:"bridge-windows-job-proof",version:"1"}});
  child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
  const readiness=await rpc("windowsSandbox/readiness",{});
  assert.equal(readiness.status,"ready");
  assert.equal(await hash(exe),expected);
  const command = probe === undefined ? [exe] : [exe, String(process.pid)];
  let native, held, stopReceipt;
  try {
    if (probe === "--check-native-handles") {
      assert.equal(process.versions.modules, "147");
      assert.ok(isAbsolute(addonPath) && isAbsolute(supervisorPath));
      assert.equal(await hash(addonPath),addonDigest);
      assert.equal(await hash(supervisorPath),supervisorDigest);
      native = createRequire(import.meta.url)(addonPath);
      const fixture = join(cwd,"hold-fixture.cjs");
      assert.equal(await readFile(fixture,"utf8"),"setTimeout(() => {}, 30000);\n");
      const commandLine = '"'+process.execPath+'" "'+fixture+'"';
      held = native.launch(supervisorPath,supervisorDigest,process.execPath,commandLine,cwd,
        Buffer.from("SystemRoot="+root+"\0\0","utf16le"));
      const running = native.poll(held);
      assert.equal(running.state,"running");
      command.push(String(running.supervisorPid));
    }
    const result=await rpc("command/exec",{command,cwd,env,timeoutMs:25000,
      streamStdoutStderr:true,processId:"bridge-windows-job-proof"});
    const evidence=Buffer.concat(frames).toString("utf8")+result.stdout+result.stderr;
    if (held) {
      assert.equal(native.poll(held).state,"running","Supervisor must stay live while the probe runs");
      native.stop(held);
      const deadline = performance.now() + 3000;
      do {
        stopReceipt = native.poll(held);
        if (stopReceipt.state !== "running") break;
        await delay(10);
      } while (performance.now() < deadline);
      assert.equal(stopReceipt.state,"stopped");
      assert.equal(stopReceipt.exitCode,1223);
    }
    console.log(JSON.stringify({readiness,runnerSha256:runner.checksum,proofSha256:expected,exitCode:result.exitCode,
      evidence,...(stopReceipt?{stopReceipt:{state:stopReceipt.state,exitCode:stopReceipt.exitCode},addonDigest,supervisorDigest}:{})},null,2));
    if(result.exitCode!==0)process.exitCode=1;
  } finally { if (held) native.abandon(held); }
} finally {
  lines.close();
  child.stdin.end();
}
