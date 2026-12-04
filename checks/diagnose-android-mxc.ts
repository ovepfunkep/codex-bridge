import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AppServer } from "../src/app-server.js";
import { restrictedSettings } from "../src/codex.js";

const [executable, jdk, gradle] = process.argv.slice(2);
const probe = await mkdtemp(resolve(".android-mxc-probe-"));
const cwd = join(probe, "source");
const home = join(probe, "command-home");
await mkdir(cwd);
await mkdir(home);
await writeFile(join(cwd, "settings.gradle"), "rootProject.name = 'bridge-mxc-control'\n");
await writeFile(join(cwd, "gradle.properties"), "org.gradle.jvmargs=-Xmx512m -Dfile.encoding=UTF-8\n");
const node = process.execPath;
const quote = (path: string) => JSON.stringify(path.replaceAll("\\", "/"));
const settings = restrictedSettings(cwd, true);
settings[settings.findIndex(setting => setting.startsWith("permissions.bridge.filesystem="))] =
  'permissions.bridge.filesystem={":minimal"="read",' + quote(cwd) + '="write",' +
  [dirname(node), jdk, gradle].map(path => quote(path) + '="read"').join(",") + "}";
const signal = AbortSignal.timeout(150_000);
const server = new AppServer(cwd, true, signal, { executable, home, settings, checksum: "" });
const nodeProbe = "const net=require('node:net'); const s=net.createServer(c=>c.end());" +
  "const fail=e=>{console.error(JSON.stringify({code:e.code,errno:e.errno,syscall:e.syscall}));process.exit(1)};" +
  "s.on('error',fail);s.listen(0,'127.0.0.1',()=>{const c=net.connect(s.address().port,'127.0.0.1');" +
  "c.on('error',fail);c.on('connect',()=>{console.log('connected');c.end();s.close()});});";
const system = process.env.SystemRoot ?? "C:\\Windows";
const env = { JAVA_HOME: jdk, GRADLE_USER_HOME: join(cwd, "gradle-cache"),
  PATH: [dirname(node), join(jdk, "bin"), join(system, "System32")].join(";"), SYSTEMROOT: system, WINDIR: system };
try {
  const baseline = spawnSync(node, ["-e", nodeProbe], { env, cwd, encoding: "utf8", timeout: 5000 });
  console.log(JSON.stringify({ outsideMXCExit: baseline.status, outsideMXCOutput: baseline.stdout.trim() }));
  await server.initialize(false);
  const readiness = await server.request("windowsSandbox/readiness", {});
  const socket = await server.request("command/exec", { command: [node, "-e", nodeProbe], cwd, env, timeoutMs: 5000 });
  console.log(JSON.stringify({ readiness, insideMXC: socket }));
  const result = await server.request("command/exec", { command: [join(jdk, "bin/java.exe"), "-jar",
    join(gradle, "lib", "gradle-gradle-cli-main-9.3.1.jar"), "--offline", "--no-daemon", "--stacktrace", "--console=plain", "help"],
    cwd, env, timeoutMs: 110_000, outputBytesCap: 192 * 1024 }) as { exitCode: number; stdout: string; stderr: string };
  await writeFile(join(probe, "gradle.stdout.txt"), result.stdout ?? "");
  await writeFile(join(probe, "gradle.stderr.txt"), result.stderr ?? "");
  console.log(JSON.stringify({ exit: result.exitCode, logs: probe, failure: result.stderr?.split("\n").filter(value =>
    /could not connect|Caused by:|permission denied|access is denied|socketexception/i.test(value)).slice(0, 15) }));
} finally {
  await server.close(true);
}
