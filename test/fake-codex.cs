using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

static class FakeCodex
{
    private const string NewThread = "881c85d5-326b-4d82-8b35-b22bb5de88d1";
    private const string Turn = "441c85d5-326b-4d82-8b35-b22bb5de88d1";
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    private static void Send(object value)
    {
        Console.WriteLine(Json.Serialize(value));
    }

    private static object Counts(int multiplier)
    {
        return new { inputTokens = 20 * multiplier, cachedInputTokens = 10 * multiplier,
                     outputTokens = 5 * multiplier, reasoningOutputTokens = 2 * multiplier, totalTokens = 25 * multiplier };
    }

    public static void Main(string[] args)
    {
        // The framework compiler targets legacy path defaults even on .NET 4.8.
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        if (args.Length == 1 && args[0] == "--version")
        {
            Console.WriteLine("codex-cli 0-fixture");
            return;
        }
        var home = Environment.GetEnvironmentVariable("CODEX_HOME");
        var authFile = Path.Combine(home, "auth.json");
        if (Path.GetFileName(home) == "output-probe-home" && Array.IndexOf(args, "app-server") >= 0)
        {
            RunOutputProbe(args);
            return;
        }
        if (Path.GetFileName(home) == "command-home" && Array.IndexOf(args, "app-server") >= 0)
        {
            RunCheckServer();
            return;
        }
        var ivan = home.EndsWith("ivan");
        if (Array.IndexOf(args, "cli_auth_credentials_store=\"file\"") < 0
            || Array.IndexOf(args, "sqlite_home=" + Json.Serialize(home.Replace('\\', '/'))) < 0
            || Environment.GetEnvironmentVariable("OPENAI_API_KEY") != null
            || Environment.GetEnvironmentVariable("CODEX_API_KEY") != null
            || Environment.GetEnvironmentVariable("CODEX_SQLITE_HOME") != null
            || !File.Exists(authFile))
        {
            Console.Error.WriteLine("Not logged in");
            Environment.ExitCode = 1;
            return;
        }
        if (Array.IndexOf(args, "login") >= 0 && Array.IndexOf(args, "status") >= 0)
        {
            Console.WriteLine("Logged in using ChatGPT");
            return;
        }
        if (Array.IndexOf(args, "exec") >= 0)
        {
            RunExec(args);
            return;
        }
        var email = File.ReadAllText(authFile);
        File.WriteAllText(Path.Combine(home, "app-server-" + Process.GetCurrentProcess().Id + "-" + Guid.NewGuid() + ".fixture"), "");
        var thread = NewThread;
        var previous = false;
        var reviewPending = false;
        var edit = Array.Exists(args, argument => argument.StartsWith("permissions.bridge.filesystem") && argument.Contains("=\"write\""));
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var message = Json.Deserialize<Dictionary<string, object>>(line);
            if (!message.ContainsKey("id")) continue;
            var id = message["id"];
            var method = (string)message["method"];
            var parameters = (Dictionary<string, object>)message["params"];
            if (method == "initialize") Send(new { id, result = new { userAgent = "fixture" } });
            else if (method == "account/read") Send(new { id, result = new { account = new { type = "chatgpt", email } } });
            else if (method == "model/list")
            {
                Send(new { id, result = new { data = new[] {
                    new { id = "fixture-model", model = "fixture-model", displayName = "Fixture", isDefault = true,
                        defaultReasoningEffort = "medium", supportedReasoningEfforts = new[] { new { reasoningEffort = "low" }, new { reasoningEffort = "medium" } } },
                    new { id = ivan ? "ivan-model" : "sonya-model", model = ivan ? "ivan-model" : "sonya-model",
                        displayName = "Profile model", isDefault = false, defaultReasoningEffort = "high",
                        supportedReasoningEfforts = new[] { new { reasoningEffort = "high" } } }
                 }, nextCursor = (string)null } });
            }
            else if (method == "account/rateLimits/read") Send(new { id, result = new {
                ordinaryUsageAllowed = File.Exists(Path.Combine(home, "quota-available.txt")), accountId = "private-token-fixture",
                rateLimits = new { limitId = "codex", rateLimitReachedType = "rate_limit_reached", primary = new {
                    usedPercent = email.StartsWith("renewed") ? 37 : ivan ? 100 : 61, windowDurationMins = 300, resetsAt = 1796030000
                } }
            } });
            else if (method == "thread/read")
            {
                var threadId = (string)parameters["threadId"];
                Send(new { id, result = new { thread = new { id = threadId, cwd = Environment.CurrentDirectory,
                    path = @"\\?\" + FileFor(threadId) } } });
            }
            else if (method == "thread/start" || method == "thread/resume")
            {
                previous = method == "thread/resume";
                if (previous) thread = (string)parameters["threadId"];
                Send(new { id, result = new {
                    thread = new { id = thread },
                    cwd = Environment.CurrentDirectory,
                    model = "fixture-model", reasoningEffort = "medium", approvalPolicy = "never",
                    activePermissionProfile = new { id = "bridge", extends = (string)null },
                    sandbox = new { type = edit ? "workspaceWrite" : "readOnly", networkAccess = false }
                } });
            }
            else if (method == "review/start")
            {
                var target = (Dictionary<string, object>)parameters["target"];
                var profile = ivan ? "ivan" : "sonya";
                var model = Array.Find(args, value => value.StartsWith("review_model="));
                var effort = Array.Find(args, value => value.StartsWith("model_reasoning_effort="));
                Send(new { id, result = new { reviewThreadId = thread, turn = new { id = Turn } } });
                var status = Git("status --porcelain --untracked-files=all");
                if (File.ReadAllText(".git/bridge-context/status.txt").Trim() != status.Trim()) Environment.Exit(6);
                if (File.Exists("sleep-review.txt"))
                {
                    // A pending review must keep processing App Server requests.
                    reviewPending = true;
                    continue;
                }
                var answer = profile + " " + model + " " + effort + "\n" + target["type"] + "\n" + status
                    + "\n" + Git("diff --no-ext-diff") + "\n" + Git("diff --cached --no-ext-diff");
                WriteReviewRollout(home, thread, model, effort);
                Send(new { method = "item/completed", @params = new { threadId = thread, turnId = Turn,
                    item = new { type = "exitedReviewMode", review = answer } } });
                Send(new { method = "turn/completed", @params = new { threadId = thread, turn = new { id = Turn, status = "completed" } } });
            }
            else if (method == "turn/interrupt" && reviewPending && (string)parameters["threadId"] == thread && (string)parameters["turnId"] == Turn)
            {
                reviewPending = false;
                Send(new { id, result = new { } });
                Send(new { method = "turn/completed", @params = new { threadId = thread, turn = new { id = Turn, status = "interrupted" } } });
            }
            else if (method == "turn/start")
            {
                var input = (System.Collections.IList)parameters["input"];
                var prompt = (string)((Dictionary<string, object>)input[0])["text"];
                Send(new { id, result = new { turn = new { id = Turn } } });
                Send(new { method = "turn/started", @params = new { threadId = thread, turn = new { id = Turn, status = "inProgress" } } });
                if (prompt.EndsWith("Sleep")) Thread.Sleep(30000);
                var change = Regex.Match(prompt, @"Write:(\d+)$");
                if (change.Success) File.WriteAllText("example.txt", "Bridge fixture " + change.Groups[1].Value + "\n");
                Send(new { method = "item/completed", @params = new { threadId = thread, turnId = Turn,
                    item = new { type = "agentMessage", text = "Fixture answer" } } });
                Send(new { method = "thread/tokenUsage/updated", @params = new {
                    threadId = thread, turnId = Turn, tokenUsage = new { total = Counts(previous ? 2 : 1), last = Counts(1) }
                } });
                Send(new { method = "turn/completed", @params = new { threadId = thread, turn = new { id = Turn, status = "completed" } } });
            }
        }
    }

    // Simulates the RPC and checks the requested grant. It does not simulate Windows enforcement.
    private static void RunOutputProbe(string[] args)
    {
        var permissions = Array.Find(args, arg => arg.StartsWith("permissions.bridge.filesystem="));
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var message = Json.Deserialize<Dictionary<string, object>>(line);
            if (!message.ContainsKey("id")) continue;
            var id = message["id"];
            switch ((string)message["method"])
            {
                case "initialize": Send(new { id, result = new { userAgent = "fixture" } }); break;
                case "windowsSandbox/readiness": Send(new { id, result = new { status = "ready" } }); break;
                case "command/exec":
                    var parameters = (Dictionary<string, object>)message["params"];
                    var command = (System.Collections.IList)parameters["command"];
                    var manifest = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(ExtendedPath((string)command[5])));
                    var canaries = (System.Collections.IList)manifest["canaries"];
                    var nonce = (string)manifest["nonce"];
                    var cwd = (string)parameters["cwd"];
                    var denied = File.Exists(FixturePath("deny-output-probe.txt")) ||
                        permissions.Contains(Json.Serialize(cwd.Replace('\\', '/')) + "=\"write\"");
                    foreach (string canary in canaries)
                    {
                        var root = canary.Substring(0, Math.Max(canary.LastIndexOf('\\'), canary.LastIndexOf('/')));
                        if (!permissions.Contains(Json.Serialize(root.Replace('\\', '/')) + "=\"write\"")) denied = true;
                        if (!denied) File.WriteAllText(ExtendedPath(canary), nonce);
                    }
                    Send(new { id, result = new { exitCode = denied ? 7 : 0 } });
                    break;
                default: Send(new { id, error = new { code = -32601, message = "Unexpected output probe method." } }); break;
            }
        }
    }

    private static void RunCheckServer()
    {
        string line;
        while ((line = Console.ReadLine()) != null)
        {
            var message = Json.Deserialize<Dictionary<string, object>>(line);
            if (!message.ContainsKey("id")) continue;
            var id = message["id"];
            switch ((string)message["method"])
            {
                case "initialize": Send(new { id, result = new { userAgent = "fixture" } }); break;
                case "windowsSandbox/readiness": Send(new { id, result = new { status = "ready" } }); break;
                case "command/exec":
                    var parameters = (Dictionary<string, object>)message["params"];
                    var command = (System.Collections.IList)parameters["command"];
                    var cwd = (string)parameters["cwd"];
                    var valid = command.Count == 10 && (string)command[1] == "node_modules/typescript/bin/tsc"
                        && (string)command[2] == "--noEmit" && (string)command[3] == "--project" && (string)command[4] == "tsconfig.json"
                        && (string)command[5] == "--noCheck" && (string)command[6] == "false" && (string)command[7] == "--incremental"
                        && (string)command[8] == "--tsBuildInfoFile" && ((string)command[9]).EndsWith(".tsbuildinfo");
                    var appFile = Path.Combine(cwd, "app.ts");
                    var captured = File.Exists(appFile) && File.ReadAllText(appFile) == "export const value = 2;\n";
                    Send(new { id, result = new { exitCode = valid && captured ? 0 : 7 } });
                    break;
                default:
                    Send(new { id, error = new { code = -32601, message = "Unexpected fixture command." } });
                    break;
            }
        }
    }

    private static string FileFor(string thread) {
        return Path.Combine(Environment.GetEnvironmentVariable("CODEX_HOME"), "sessions", "rollout-fixture-" + thread + ".jsonl");
    }

    private static string Git(string args)
    {
        var start = new ProcessStartInfo("git", args) {
            UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true
        };
        using (var proc = Process.Start(start))
        {
            var output = proc.StandardOutput.ReadToEnd();
            proc.WaitForExit();
            if (proc.ExitCode != 0) throw new Exception("Fixture Git failed");
            return output;
        }
    }

    private static void WriteReviewRollout(string home, string parent, string model, string effort)
    {
        var date = DateTime.UtcNow;
        var folder = Path.Combine(home, "sessions", date.ToString("yyyy"), date.ToString("MM"), date.ToString("dd"));
        Directory.CreateDirectory(folder);
        var child = Guid.NewGuid().ToString();
        var turn = Guid.NewGuid().ToString();
        var timestamp = date.ToString("o");
        var counts = new { input_tokens = 20, cached_input_tokens = 10, output_tokens = 5, reasoning_output_tokens = 2,
            total_tokens = 25 };
        File.WriteAllLines(Path.Combine(folder, "rollout-fixture-" + child + ".jsonl"), new[] {
            Json.Serialize(new { timestamp, type = "session_meta", payload = new { id = child, parent_thread_id = parent,
                cwd = Environment.CurrentDirectory, source = new { subagent = "review" } } }),
            Json.Serialize(new { timestamp, type = "turn_context", payload = new { turn_id = turn, cwd = Environment.CurrentDirectory,
                model = model.Split('=')[1].Trim('"'), effort = effort.Split('=')[1].Trim('"') } }),
            Json.Serialize(new { timestamp, type = "event_msg", payload = new { type = "token_count",
                info = new { total_token_usage = counts, last_token_usage = counts } } }),
            Json.Serialize(new { timestamp, type = "event_msg", payload = new { type = "task_complete", turn_id = turn } })
        });
    }

    // The pinned Framework runtime also needs extended absolute paths for
    // Win32 I/O past MAX_PATH. Callers supply fixed fixture-relative names.
    private static string FixturePath(string relative) {
        string full = Path.Combine(Environment.CurrentDirectory, relative.Replace('/', '\\'));
        return ExtendedPath(full);
    }

    private static string ExtendedPath(string full) {
        if (full.StartsWith(@"\\?\")) return full;
        return full.StartsWith(@"\\") ? @"\\?\UNC\" + full.Substring(2) : @"\\?\" + full;
    }

    private static void RunExec(string[] args) {
        var resume = Array.IndexOf(args, "resume");
        var thread = resume == -1 ? Guid.NewGuid().ToString() : args[resume + 1];
        if (resume != -1 && !File.Exists(FileFor(thread))) {
            Environment.ExitCode = 1;
            return;
        }
        var turn = Guid.NewGuid().ToString();
        var prompt = Console.In.ReadToEnd();
        if (prompt.EndsWith("Test Direct Instructions") &&
            !Array.Exists(args, arg => arg.StartsWith("permissions.bridge.filesystem=") && arg.Contains("/AGENTS.md"))) {
            Console.Error.WriteLine("Error: thread/start: failed to load AGENTS.md instructions: Access is denied. (os error 5)");
            Environment.ExitCode = 1;
            return;
        }
        var modelOption = Array.IndexOf(args, "--model");
        var model = modelOption < 0 ? "fixture-model" : args[modelOption + 1];
        var effortOption = Array.Find(args, value => value.StartsWith("model_reasoning_effort="));
        var effort = effortOption == null ? "medium" : effortOption.Split('=')[1].Trim('"');
        if (prompt.Contains("Test MXC startup rejection")) {
            Console.Error.WriteLine("failed to prepare MXC sandbox: MXC requires nonempty Unicode host SystemDrive. private-stderr-fixture");
            Environment.ExitCode = 1;
            return;
        }
        if (prompt.Contains("Test Windows environment") && String.IsNullOrEmpty(Environment.GetEnvironmentVariable("SystemDrive"))) {
            Console.Error.WriteLine("failed to prepare MXC sandbox: MXC requires nonempty Unicode host SystemDrive");
            Environment.ExitCode = 1;
            return;
        }
        if (prompt.Contains("Test provider limit")) {
            Send(new { type = "turn.failed", error = new { message = "usage limit reached" } });
            Environment.ExitCode = 1;
            return;
        }
        Send(new { type = "thread.started", thread_id = thread });
        Send(new { type = "turn.started" });
        if (prompt.EndsWith("Fixture large checkpoint")) {
            var pendingRollout = FileFor(thread);
            Directory.CreateDirectory(Path.GetDirectoryName(pendingRollout));
            File.WriteAllText(pendingRollout, Json.Serialize(new { type = "session_meta", payload = new { id = thread, cwd = Environment.CurrentDirectory } }) + "\n");
            using (var file = new StreamWriter("example.txt")) {
                for (int i = 0; i < 4200; i++) file.WriteLine("checkpoint line number " + i);
            }
            Send(new { type = "item.completed", item = new { type = "agent_message", text = "Fixture saved intermediate edits" } });
            Thread.Sleep(15000);
        }
        if (prompt.Contains("Fixture long check")) Thread.Sleep(605000);
        if (prompt.EndsWith("Direct fixture write") || prompt.EndsWith("Direct fixture cancel")) {
            File.WriteAllText("src/direct.txt", "Agent edit\n");
            File.WriteAllText("src/created.txt", "New result\n");
            Send(new { type = "item.completed", item = new { type = "agent_message", text = "Direct fixture wrote files" } });
            if (prompt.EndsWith("Direct fixture cancel")) Thread.Sleep(30000);
        }
        if (prompt.EndsWith("Fixture tamper read-only dependency"))
            File.WriteAllText("reference/cam05/1.0.0/contract/api.h", "int altered;\n");
        if (prompt.EndsWith("Fixture scoped C++ output") || prompt.EndsWith("Fixture scoped output with stray file")) {
            File.WriteAllText(FixturePath("ports/cam05-core/core.cpp"), "int scoped_answer() { return 45; }\n");
            File.WriteAllText(FixturePath("ports/cam05-core/core.hpp"), "int scoped_answer();\n");
            if (prompt.EndsWith("Fixture scoped output with stray file"))
                File.WriteAllText(FixturePath("ports/stray.cpp"), "int outside_scope;\n");
        }
        if (prompt.EndsWith("Fixture project engineering output")) {
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/core.cpp"), "int project_answer() { return 45; }\n");
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/core.hpp"), "int project_answer();\n");
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/CMakeLists.txt"), "add_library(cam05-core core.cpp)\n");
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/Buildfile"), "build cam05-core\n");
            File.WriteAllText(FixturePath("engineering/engine.zig"), "pub const answer = 45;\n");
            File.Delete(FixturePath("engineering/obsolete.variant"));
        }
        if (prompt.EndsWith("Fixture protected engineering output")) {
            File.WriteAllText(FixturePath("vision-lab/reference/cam05/1.0.0/api.hpp"), "int tampered();\n");
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/.env"), "SYNTHETIC=true\n");
            File.WriteAllBytes(FixturePath("vision-lab/ports/cam05-core/unknown.variant"), new byte[] { 0, 0xff });
            File.WriteAllText(FixturePath("vision-lab/ports/cam05-core/rejected.variant"),
                "key=ghp_" + "ABCDEFGHIJKLMNOPQRST\n");
        }
        if (prompt.EndsWith("Fixture new native files")) {
            Directory.CreateDirectory("native/new");
            File.WriteAllText("native/new/kernel.cxx", "int native_answer() { return 42; }\n");
            File.WriteAllText("native/new/kernel.hh", "int native_answer();\n");
        }
        if (prompt.EndsWith("Fixture unseen directory") || prompt.EndsWith("Fixture protected output")) {
            Directory.CreateDirectory("new-feature/tools");
            File.WriteAllText("new-feature/tools/source.py", "print(42)\n");
            if (prompt.EndsWith("Fixture protected output")) File.WriteAllText(".env", "SYNTHETIC_PROTECTED_DATA\n");
        }
        if (prompt.EndsWith("Fixture binary checkpoint")) {
            Directory.CreateDirectory("new-feature");
            File.WriteAllText("new-feature/diagnostics-archive.mjs", "export const entry = 1;\n");
            var bytes = new byte[90000];
            bytes[0] = 255; bytes[1] = 216; bytes[2] = 255;
            File.WriteAllBytes("new-feature/example.jpg", bytes);
        }
        if (prompt.EndsWith("Fixture approved inputs")) {
            var jpeg = Directory.GetFiles(FixturePath(".bridge-inputs"), "*-capture.jpg");
            var json = Directory.GetFiles(FixturePath(".bridge-inputs"), "*-case.json");
            if (jpeg.Length != 1 || json.Length != 1 || File.ReadAllBytes(jpeg[0])[1] != 216 ||
                File.ReadAllText(json[0]) != "{\"fixture\":42}") Environment.Exit(19);
            File.WriteAllText("example.txt", "Approved inputs verified\n");
        }
        if (prompt.EndsWith("Fixture npm diagnostics") || prompt.EndsWith("Fixture npm directory with source")) {
            Directory.CreateDirectory(FixturePath("web/.npm-test-cache/_logs"));
            File.WriteAllText(FixturePath("web/.npm-test-cache/_update-notifier-last-checked"), "");
            File.WriteAllText(FixturePath("web/.npm-test-cache/_logs/2026-01-01T10_10_10_000Z-debug-0.log"),
                "0 verbose cli synthetic npm\n1 info using npm@11.0.0\n2 info using node@v24.0.0\n");
            File.WriteAllText("example.txt", "Intended change\n");
            if (prompt.EndsWith("Fixture npm directory with source")) File.WriteAllText(FixturePath("web/.npm-test-cache/source.ts"), "export const value = 42;\n");
        }
        if (prompt.EndsWith("Fixture task scratch")) {
            const string cachePrefix = "shell_environment_policy.set.npm_config_cache=";
            const string tempPrefix = "shell_environment_policy.set.TEMP=";
            var cache = Json.Deserialize<string>(Array.Find(args, arg => arg.StartsWith(cachePrefix)).Substring(cachePrefix.Length));
            var temp = Json.Deserialize<string>(Array.Find(args, arg => arg.StartsWith(tempPrefix)).Substring(tempPrefix.Length));
            Directory.CreateDirectory(cache);
            File.WriteAllText(Path.Combine(cache, ".private-diagnostics"), "Synthetic temp cache\n");
            File.WriteAllText(Path.Combine(temp, "compiler.tmp"), "Synthetic compiler output\n");
            File.WriteAllText("example.txt", "Intended change\n");
        }
        if (prompt.Contains("Fixture mailbox:")) {
            const string prefix = "shell_environment_policy.set.TEMP=";
            var temp = Json.Deserialize<string>(Array.Find(args, arg => arg.StartsWith(prefix)).Substring(prefix.Length));
            File.WriteAllText("web/app.ts", "export const value = 2;\n");
            if (!prompt.EndsWith("Fixture mailbox: none")) {
                File.WriteAllText(Path.Combine(temp, "bridge-check.request"), "");
                var result = Path.Combine(temp, "bridge-check.result.json");
                var ready = false;
                for (int attempt = 0; attempt < 160; attempt++) {
                    // Bridge keeps the writable handle open to pin the mailbox file.
                    using (var stream = new FileStream(result, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                    using (var reader = new StreamReader(stream))
                    {
                        var receipt = reader.ReadToEnd();
                        if (receipt.EndsWith("}") && receipt.Contains("\"status\"")) { ready = true; break; }
                    }
                    Thread.Sleep(50);
                }
                if (!ready) Environment.Exit(23);
                if (prompt.EndsWith("Fixture mailbox: edit after check"))
                    File.WriteAllText("web/app.ts", "export const value = 3;\n");
            }
        }
        if (prompt.EndsWith("Fixture synthetic replay")) {
            Directory.CreateDirectory("feature/fixtures");
            File.WriteAllText("feature/replay.ts", "export const frames = 1;\n");
            File.WriteAllText("feature/fixtures/replay-v1.json", "{\"frames\":[0]}\n");
        }
        if (prompt.EndsWith("Sleep")) Thread.Sleep(30000);
        var change = Regex.Match(prompt, @"Write:(\d+)$");
        if (change.Success) File.WriteAllText("example.txt", "Bridge fixture " + change.Groups[1].Value + "\n");
        var path = FileFor(thread);
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        var timestamp = DateTime.UtcNow.ToString("o");
        var total = Counts(resume == -1 ? 1 : 2);
        File.AppendAllLines(path, new string[] {
            Json.Serialize(new { timestamp, type = "turn_context", payload = new {
                turn_id = turn, cwd = Environment.CurrentDirectory, model, effort
            } }),
            Json.Serialize(new { timestamp, type = "event_msg", payload = new { type = "token_count", info = new {
                total_token_usage = new { input_tokens = resume == -1 ? 20 : 40, cached_input_tokens = resume == -1 ? 10 : 20,
                    output_tokens = resume == -1 ? 5 : 10, reasoning_output_tokens = resume == -1 ? 2 : 4,
                    total_tokens = resume == -1 ? 25 : 50 },
                last_token_usage = new { input_tokens = 20, cached_input_tokens = 10, output_tokens = 5,
                    reasoning_output_tokens = 2, total_tokens = 25 }
            } } }),
            Json.Serialize(new { timestamp, type = "event_msg", payload = new { type = "task_complete", turn_id = turn } })
        });
        if (prompt.Contains("Test reroute")) Send(new { type = "item.completed", item = new { type = "error", message = "model rerouted: fixture-model -> fixture-rerouted (Service)" } });
        var inline = Array.IndexOf(args, "features.shell_tool=false") >= 0;
        var answer = inline ? (prompt.Contains("Selected files (JSON data)") ? "Inline text received" : "Inline continued") : "Fixture answer";
         if (prompt.EndsWith("Test Direct Read") || prompt.EndsWith("Test Direct Instructions")) answer = File.ReadAllText("example.txt").Trim();
        if (prompt.EndsWith("Direct fixture inspect new")) answer = File.ReadAllText("src/user-added.txt").Trim();
        if (prompt.Contains("Test profile ownership")) {
            answer = (Environment.GetEnvironmentVariable("CODEX_HOME").EndsWith("ivan") ? "ivan" : "sonya")
                + (inline ? ":inline" : ":agent");
        }
        if (prompt.Contains("Test repository discovery")) {
            if (prompt.Contains("Selected files") || prompt.Contains("FULL_REPOSITORY_SENTINEL")) Environment.Exit(4);
            if (!prompt.Contains(".git/bridge-context/status.txt") || !File.ReadAllText(".git/bridge-context/staged.patch").Contains("STAGED_LATER")
                || !File.ReadAllText(".git/bridge-context/unstaged.patch").Contains("UNSTAGED_LATER")) Environment.Exit(6);
            answer = Git("status --porcelain --untracked-files=all") + "\n" + Git("log --format=%s");
            if (File.Exists("new-review.ts")) answer += "\n" + File.ReadAllText("new-review.ts");
            if (File.Exists(".env") || File.Exists("signing.properties") || File.Exists("credential-sample.txt"))
                Environment.Exit(5);
        }
        Send(new { type = "item.completed", item = new { type = "agent_message", text = answer } });
        Send(new { type = "turn.completed", usage = new { input_tokens = resume == -1 ? 20 : 40,
            cached_input_tokens = resume == -1 ? 10 : 20, output_tokens = resume == -1 ? 5 : 10,
            reasoning_output_tokens = resume == -1 ? 2 : 4 } });
    }
}
