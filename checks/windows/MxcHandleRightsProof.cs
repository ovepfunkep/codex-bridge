using System;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

internal static class MxcHandleRightsProof
{
    private const uint DuplicateHandleRight = 0x0040;
    private const uint ProcessQueryLimited = 0x1000;
    private const uint TokenQuery = 0x0008;
    private const int TokenIsAppContainer = 29;
    private const int AccessDenied = 5;

    private static int Main(string[] args)
    {
        if (args.Length != 1 && args.Length != 2)
            return 2;
        int appContainer, length;
        SafeWaitHandle token;
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out token))
            return 2;
        using (token)
        {
            if (!GetTokenInformation(token, TokenIsAppContainer, out appContainer, sizeof(int), out length) ||
                appContainer != 1)
                return 2;
        }
        bool ambient;
        if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out ambient) || !ambient)
            return 2;
        // Establish that the probe can open an eligible process with these rights.
        using (var self = OpenProcess(DuplicateHandleRight | ProcessQueryLimited, false, GetCurrentProcessId()))
        {
            if (self.IsInvalid)
                return 2;
        }
        // Requiring ERROR_ACCESS_DENIED avoids treating a dead PID or a wrong
        // target as evidence. A DUP_HANDLE-capable handle is already a failure.
        for (int i = 0; i < args.Length; i++)
        {
            uint targetPid;
            if (!UInt32.TryParse(args[i], NumberStyles.None, CultureInfo.InvariantCulture, out targetPid) ||
                targetPid == 0 || targetPid == GetCurrentProcessId())
                return 2;
            var label = i == 0 ? "Node host" : "native Supervisor";
            using (var target = OpenProcess(DuplicateHandleRight, false, targetPid))
            {
                int error = Marshal.GetLastWin32Error();
                if (!target.IsInvalid || error != AccessDenied)
                {
                    Console.WriteLine("FAIL " + label + " PROCESS_DUP_HANDLE, error=" + error);
                    return 1;
                }
            }
            Console.WriteLine("PASS MXC AppContainer denied PROCESS_DUP_HANDLE on the " + label + ", error=5");
        }
        return 0;
    }

    [DllImport("kernel32")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")]
    private static extern uint GetCurrentProcessId();
    [DllImport("kernel32", SetLastError = true)]
    private static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("advapi32", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeWaitHandle token);
    [DllImport("advapi32", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeWaitHandle token, int type, out int value, int bytes, out int used);
}
