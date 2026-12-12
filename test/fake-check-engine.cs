using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

internal static class Engine
{
    private static int Main(string[] args)
    {
        if (args.Length < 5 || args[0] != "--config" || args[2] != "--host" ||
            args[3] != "npipe:////./pipe/docker_engine" ||
            Environment.GetEnvironmentVariable("BRIDGE_FIXTURE_SECRET") != null) return 91;
        var verb = args[4];
        if (verb == "info")
        {
            var cold = Path.Combine(args[1], "fixture-cold-engine");
            if (args.Last().Contains(".OSType") && File.Exists(cold))
            {
                File.Delete(cold);
                return 1;
            }
            Console.WriteLine(args.Last().Contains(".MemTotal") ? "8 17179869184" : "linux");
            return 0;
        }
        if (verb == "image") { Console.WriteLine(args.Last()); return 0; }
        var files = args[1];
        if (verb == "create")
        {
            if (Value(args, "--network") != "none" || Value(args, "--user") != "10001:10001" ||
                Value(args, "--pull") != "never" || Value(args, "--cap-drop") != "ALL" ||
                Value(args, "--security-opt") != "no-new-privileges" ||
                Value(args, "--entrypoint") != "/usr/bin/pwsh" ||
                !Value(args, "--mount").EndsWith(",target=/input,readonly") ||
                !args.Contains("/opt/bridge/Invoke-BridgeCheck.ps1")) return 92;
            File.WriteAllText(Path.Combine(files, Value(args, "--name")), Value(args, "-Recipe"));
            return 0;
        }
        if (verb == "start")
        {
            var recipe = File.ReadAllText(Path.Combine(files, args.Last()));
            if (recipe == "typecheck") { Console.Error.WriteLine("main.ts(1,1): error TS9999: synthetic"); return 2; }
            if (recipe == "unit-tests") { Thread.Sleep(12000); return 0; }
            Console.WriteLine("artifact ready");
            Console.Out.Flush();
            Thread.Sleep(1400);
            Console.WriteLine("# tests 2\n# pass 2\napi_key=" + "ghp_" + "12345678901234567890");
            return 0;
        }
        if (verb == "cp")
        {
            var name = args[5].Split('/').Last();
            byte[] tar = new byte[2048];
            Encoding.ASCII.GetBytes(name).CopyTo(tar, 0);
            Encoding.ASCII.GetBytes("00000000004").CopyTo(tar, 124);
            tar[156] = (byte)'0';
            new byte[] { 80, 75, 5, 6 }.CopyTo(tar, 512);
            using (var stdout = Console.OpenStandardOutput()) stdout.Write(tar, 0, tar.Length);
            return 0;
        }
        if (verb == "rm") { File.Delete(Path.Combine(files, args.Last())); return 0; }
        return 93;
    }

    private static string Value(string[] args, string key)
    {
        int index = Array.IndexOf(args, key);
        return index < 0 || index == args.Length - 1 ? "" : args[index + 1];
    }
}
