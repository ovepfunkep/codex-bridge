import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const cli = process.argv[2];
const root = await mkdtemp(join(process.cwd(), "app-exec-probe-"));
const cwd = join(root, "workspace"), home = join(root, "codex-home"), outside = join(root, "outside.txt");
await mkdir(cwd); await mkdir(home); await writeFile(outside, "CONTROL");
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|LOCALAPPDATA)$/i.test(name)));
const windows = process.env.SystemRoot || "C:\\Windows";
const command = join(windows, "System32", "cmd.exe");
const named = process.argv.includes("--named-profile");
const filesystem = Object.fromEntries([[":minimal","read"], [cwd.replaceAll("\\","/"),"write"], [dirname(process.execPath).replaceAll("\\","/"),"read"]]);
const settings = Object.entries(filesystem).map(([path, level]) => JSON.stringify(path) + "=" + JSON.stringify(level)).join(",");
const child = spawn(cli, ["-c", 'windows.sandbox="mxc"', "-c", 'approval_policy="never"', "-c", "mcp_servers={}",
  "-c", "plugins={}", "-c", "features.hooks=false", "-c", 'shell_environment_policy.inherit="none"', "-c", "allow_login_shell=false",
  "-c", "shell_environment_policy.set.SYSTEMROOT=" + JSON.stringify(windows), "-c", "shell_environment_policy.set.WINDIR=" + JSON.stringify(windows),
  ...(named ? ["-c", 'default_permissions="bridge_probe"', "-c", "permissions.bridge_probe.filesystem={" + settings + "}",
    "-c", "permissions.bridge_probe.network.enabled=false"] : []), "app-server", "--listen", "stdio://"], { cwd, env: { ...env, CODEX_HOME: home, BRIDGE_PROBE_SECRET: "SYNTHETIC_ONLY", OPENAI_API_KEY: "SYNTHETIC_ONLY" }, windowsHide: true });
const pending = new Map(), methods = [], notifications = [];
let id = 0, stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
child.stdin.on("error", () => {});
child.on("error", (error) => { for (const { reject } of pending.values()) reject(error); });
const lines = createInterface({ input: child.stdout });
lines.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method && msg.id === undefined) notifications.push(msg);
  const request = msg.id === undefined ? null : pending.get(msg.id);
  if (request) { pending.delete(msg.id); request.resolve(msg.error ? { error: msg.error } : { result: msg.result }); }
});
function rpc(method, params) {
  const requestId = ++id;
  methods.push(method);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(requestId); reject(Error(method + " did not answer")); }, 11000);
    pending.set(requestId, { resolve: (result) => { clearTimeout(timer); resolve(result); },
      reject: (error) => { clearTimeout(timer); reject(error); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
  });
}
function exec(argv, extra = {}) {
  return rpc("command/exec", { command: argv, cwd, timeoutMs: 4000, ...(named ? {} : { sandboxPolicy: {
    type: "workspaceWrite", writableRoots: [cwd], networkAccess: false,
    excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    ...(process.argv.includes("--restricted-read") ? { readOnlyAccess: { type: "restricted", includePlatformDefaults: true,
      readableRoots: [windows, dirname(process.execPath), cwd] } } : {}),
  } }), ...extra });
}
try {
  const init = await rpc("initialize", { clientInfo: { name: "bridge-command-experiment", version: "1.0.0" } });
  assert.ok(init.result, JSON.stringify(init));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");
  try { console.log(JSON.stringify({ readiness: await rpc("windowsSandbox/readiness", {}) })); }
  catch (error) { console.log(JSON.stringify({ readinessError: error.message })); }
  const first = await exec([command, "/d", "/c", "cd & echo PROBE & exit /b 7"], { processId: "bridge-stream", streamStdoutStderr: true });
  const stream = notifications.filter((x) => x.method === "command/exec/outputDelta").map((x) => Buffer.from(x.params.deltaBase64 ?? "", "base64").toString());
  console.log(JSON.stringify({ command: first, streamEvents: stream.length, streamedProbe: stream.join("").includes("PROBE"), streamOutput: stream.join("").slice(0, 500), keys: notifications[0]?.params && Object.keys(notifications[0].params) }));
  const node = process.execPath;
  console.log(JSON.stringify({ node: await exec([node, "-e", "console.log(\"NODE_PROBE\");process.exit(7)"]) }));
  if (first.result?.exitCode === 7) {
    const file = await exec([command, "/d", "/c", "echo BAD>..\\outside.txt & echo OK>inside.txt"]);
    const outsideUnchanged = await readFile(outside, "utf8") === "CONTROL";
    const insideWritten = (await readFile(join(cwd, "inside.txt"), "utf8").catch(() => "")).trim() === "OK";
    const envCheck = await exec([command, "/d", "/c", "if defined OPENAI_API_KEY exit /b 91 & if defined GITHUB_TOKEN exit /b 92 & if defined CODEX_BRIDGE_TUNNEL_RUNTIME_KEY exit /b 93 & exit /b 0"]);
    console.log(JSON.stringify({ fileExitCode: file.result?.exitCode, outsideUnchanged, insideWritten, secretsAbsent: envCheck.result?.exitCode === 0 }));
    const pause = (ms) => new Promise((done) => setTimeout(done, ms));
    const timerStart = Date.now();
    const timed = await exec([node, "-e", "setTimeout(()=>{},30000)"], { timeoutMs: 750 });
    const elapsedMs = Date.now() - timerStart;
    let extra;
    const tree = await exec([node, "-e", "const p=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log(p.pid);setInterval(()=>{},1000);"], { processId: "bridge-tree", streamStdoutStderr: true, timeoutMs: 6000 });
    const children = notifications.filter((msg) => msg.method === "command/exec/outputDelta" && msg.params.processId === "bridge-tree");
    const pid = Number(children.map((x) => Buffer.from(x.params.deltaBase64 ?? "", "base64").toString()).join("").trim());
    let childStopped = false;
    if (Number.isSafeInteger(pid) && pid > 0) { try { process.kill(pid, 0); } catch (e) { childStopped = e.code === "ESRCH"; } }
    const live = exec([node, "-e", "console.log('START');setInterval(()=>{},1000);"], { processId: "bridge-cancel", streamStdoutStderr: true, timeoutMs: 8000 });
    await pause(1000);
    const terminated = await rpc("command/exec/terminate", { processId: "bridge-cancel" });
    const final = await live;
    console.log(JSON.stringify({ timed, elapsedMs, tree: tree.result?.exitCode, childStarted: pid > 0, childStopped, terminated, final }));
    const listener = createServer();
    await new Promise((done) => listener.listen(0, "127.0.0.1", done));
    try {
      const port = listener.address().port;
      const probe = "const net=require('net'); const c=net.connect(" + port + ",'127.0.0.1');c.on('connect',()=>{c.end();process.exit(8)});c.on('error',()=>process.exit(0));c.setTimeout(1500,()=>process.exit(0));";
      extra = await exec([node, "-e", probe]);
    } finally { listener.close(); }
    const ownLoopback = await exec([node, "-e", "const net=require('net'); const s=net.createServer();s.on('error',()=>process.exit(9));s.listen(0,'127.0.0.1',()=>{const c=net.connect(s.address().port,'127.0.0.1');c.on('connect',()=>process.exit(0));c.on('error',()=>process.exit(10));c.setTimeout(1500,()=>process.exit(11));});"]);
    const outsideRead = await exec([node, "-e", "const fs=require(\"fs\");try{fs.readFileSync(process.argv[1]);process.exit(8)}catch{process.exit(0)}", outside]);
    const canary = await exec([node, "-e", "process.exit(process.env.BRIDGE_PROBE_SECRET || process.env.OPENAI_API_KEY ? 8 : 0)"]);
    console.log(JSON.stringify({ outerLoopback: extra, ownLoopback, outsideRead, canary }));
  }
} finally {
  child.stdin.end();
  child.kill();
  lines.close();
  console.log(JSON.stringify({ methods, turnsObserved: notifications.filter((x) => x.method?.startsWith("turn/")).length, sandboxDiagnostic: stderr.split(/\r?\n/).filter((x) => /provision|sandbox|mxc/i.test(x)).slice(0, 8) }));
}
