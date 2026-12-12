// Standalone fixture for Windows MXC. Every launch is a fixed role of this executable.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class WindowsJobProof
{
    private const int StartupMs = 5000;
    private const int ShutdownMs = 3000;
    private const int FixtureLifeMs = 30000;
    private const uint WaitTimeout = 258;
    private const uint KillOnClose = 0x2000;
    private const uint StopCode = 77;
    private const uint CrashCode = 78;
    private const uint NormalCode = 23;

    private enum Role { Normal, Tree, ExitingRoot, Branch, Leaf, CrashSupervisor }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 0)
            {
                Role role;
                if (args.Length != 1 || !Enum.TryParse(args[0], out role) ||
                    !Enum.IsDefined(typeof(Role), role) || args[0] != role.ToString())
                    throw new InvalidOperationException("Unknown fixture role");
                return RunRole(role);
            }

            bool ambientJob = InJob(GetCurrentProcess(), IntPtr.Zero);
            bool appContainer = IsAppContainer(GetCurrentProcess());
            Console.WriteLine("context ambientJob={0} appContainer={1}", ambientJob, appContainer);
            Check(ambientJob && appContainer, "MXC proof requires an AppContainer with an ambient job");

            using (var control = Launch(Role.Leaf, null))
            {
                try
                {
                    NormalExit(control);
                    ForcedStop(control, false);
                    ForcedStop(control, true);
                    StopAfterRootExit(control);
                    SupervisorFailure(control);
                }
                finally
                {
                    if (Wait(control, 0) == WaitTimeout) KillProcess(control, StopCode);
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }

    private static int RunRole(Role role)
    {
        switch (role)
        {
            case Role.Normal:
                return (int)NormalCode;
            case Role.Tree:
            case Role.ExitingRoot:
                using (Launch(Role.Branch, null)) { }
                if (role == Role.ExitingRoot) return (int)NormalCode;
                break;
            case Role.Branch:
                using (Launch(Role.Leaf, null)) { }
                break;
            case Role.CrashSupervisor:
                // This worker owns the only inner job handle. The observer owns a separate outer job.
                using (var inner = NewJob())
                using (var root = Launch(Role.Tree, inner))
                {
                    AwaitCounts(inner, 3, 3, StartupMs);
                    Thread.Sleep(FixtureLifeMs);
                }
                return 0;
        }
        Thread.Sleep(FixtureLifeMs);
        return 0;
    }

    private static void NormalExit(SafeWaitHandle control)
    {
        using (var job = NewJob())
        using (var root = Launch(Role.Normal, job))
        {
            CheckExit(root, NormalCode, StartupMs);
            AwaitCounts(job, 1, 0, ShutdownMs);
            CheckControl(control, job);
            Console.WriteLine("PASS normal rootExit=23 total=1 active=0 controlAlive=True");
        }
    }

    private static void ForcedStop(SafeWaitHandle control, bool timeout)
    {
        using (var job = NewJob())
        using (var root = Launch(Role.Tree, job))
        {
            AwaitCounts(job, 3, 3, StartupMs);
            CheckControl(control, job);
            if (timeout) Check(Wait(root, 150) == WaitTimeout, "Fixture exited before its deadline");
            // The harness requests cancellation immediately when the tree is ready, or after the deadline.
            StopTree(job, root, StopCode, 3);
            CheckControl(control, job);
            Console.WriteLine("PASS {0} total=3 activeBefore=3 activeAfter=0 controlAlive=True",
                timeout ? "timeout" : "cancel");
        }
    }

    private static void StopAfterRootExit(SafeWaitHandle control)
    {
        using (var job = NewJob())
        using (var root = Launch(Role.ExitingRoot, job))
        {
            CheckExit(root, NormalCode, StartupMs);
            AwaitCounts(job, 3, 2, StartupMs);
            CheckControl(control, job);
            StopTree(job, root, NormalCode, 3);
            CheckControl(control, job);
            Console.WriteLine("PASS root-exit rootExit=23 total=3 activeBefore=2 activeAfter=0 controlAlive=True");
        }
    }

    private static void SupervisorFailure(SafeWaitHandle control)
    {
        using (var observer = NewJob())
        using (var supervisor = Launch(Role.CrashSupervisor, observer))
        {
            AwaitCounts(observer, 4, 4, StartupMs);
            CheckControl(control, observer);
            // No call to TerminateJobObject on either job. The observer keeps its own job open.
            KillProcess(supervisor, CrashCode);
            AwaitCounts(observer, 4, 0, ShutdownMs);
            CheckControl(control, observer);
            Console.WriteLine("PASS supervisor-failure forcedExit=78 observerTotal=4 activeBefore=4 activeAfter=0 controlAlive=True");
        }
    }

    private static void StopTree(SafeWaitHandle job, SafeWaitHandle root, uint rootCode, uint expectedTotal)
    {
        var timer = Stopwatch.StartNew();
        Require(TerminateJobObject(job, StopCode), "TerminateJobObject");
        CheckExit(root, rootCode, RemainingShutdownMs(timer));
        AwaitCounts(job, expectedTotal, 0, RemainingShutdownMs(timer));
        RemainingShutdownMs(timer);
    }

    private static int RemainingShutdownMs(Stopwatch timer)
    {
        long remaining = ShutdownMs - timer.ElapsedMilliseconds;
        Check(remaining > 0, "Job termination exceeded the shutdown deadline");
        return (int)remaining;
    }

    private static void AwaitCounts(SafeWaitHandle job, uint total, uint active, int timeoutMs)
    {
        var timer = Stopwatch.StartNew();
        Accounting counts;
        do
        {
            Require(QueryInformationJobObject(job, 1, out counts, SizeOf<Accounting>(), IntPtr.Zero),
                "QueryInformationJobObject(BasicAccountingInformation)");
            if (counts.TotalProcesses == total && counts.ActiveProcesses == active) return;
            if (counts.TotalProcesses > total) break;
            Thread.Sleep(10);
        } while (timer.ElapsedMilliseconds < timeoutMs);
        throw new InvalidOperationException(String.Format("Expected job total={0} active={1}, observed total={2} active={3}",
            total, active, counts.TotalProcesses, counts.ActiveProcesses));
    }

    private static SafeWaitHandle NewJob()
    {
        var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        Require(!job.IsInvalid, "CreateJobObject");
        try
        {
            var limits = new ExtendedLimits();
            limits.Basic.LimitFlags = KillOnClose;
            Require(SetInformationJobObject(job, 9, ref limits, SizeOf<ExtendedLimits>()),
                "SetInformationJobObject(ExtendedLimitInformation)");
            Require(QueryInformationJobObject(job, 9, out limits, SizeOf<ExtendedLimits>(), IntPtr.Zero),
                "QueryInformationJobObject(ExtendedLimitInformation)");
            Check(limits.Basic.LimitFlags == KillOnClose, "Job does not have the requested non-breakaway limits");
            return job;
        }
        catch
        {
            job.Dispose();
            throw;
        }
    }

    private static SafeWaitHandle Launch(Role role, SafeWaitHandle job)
    {
        const uint ExtendedStartup = 0x80000;
        const uint CreateSuspended = 4;
        const int JobList = 0x2000D;
        IntPtr attributes = IntPtr.Zero;
        IntPtr jobList = IntPtr.Zero;
        bool initialized = false;
        try
        {
            var startup = new StartupEx();
            startup.Startup.Size = SizeOf<Startup>();
            uint flags = 0;
            if (job != null)
            {
                IntPtr bytes = IntPtr.Zero;
                bool measured = InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
                Check(!measured && Marshal.GetLastWin32Error() == 122 && bytes != IntPtr.Zero,
                    "InitializeProcThreadAttributeList did not return its buffer size");
                attributes = Marshal.AllocHGlobal(bytes);
                Require(InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes), "InitializeProcThreadAttributeList");
                initialized = true;
                jobList = Marshal.AllocHGlobal(IntPtr.Size);
                Marshal.WriteIntPtr(jobList, job.DangerousGetHandle());
                Require(UpdateProcThreadAttribute(attributes, 0, new IntPtr(JobList), jobList, new IntPtr(IntPtr.Size),
                    IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute(JOB_LIST)");
                startup.Startup.Size = SizeOf<StartupEx>();
                startup.Attributes = attributes;
                flags = ExtendedStartup | CreateSuspended;
            }

            string exe = Assembly.GetExecutingAssembly().Location;
            var command = new StringBuilder("\"" + exe + "\" " + role);
            ProcessInfo info;
            Require(CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, false, flags,
                IntPtr.Zero, IntPtr.Zero, ref startup, out info), job == null ? "CreateProcess(fixture)" : "CreateProcess(JOB_LIST)");
            var process = new SafeWaitHandle(info.Process, true);
            using (var thread = new SafeWaitHandle(info.Thread, true))
            {
                try
                {
                    if (job != null)
                    {
                        Check(InJob(info.Process, job.DangerousGetHandle()), "Atomic job membership missing before resume");
                        Check(IsAppContainer(info.Process), "Fixture child lacks AppContainer token");
                        uint suspendCount = ResumeThread(thread);
                        Require(suspendCount != uint.MaxValue, "ResumeThread");
                        Check(suspendCount == 1, "Unexpected fixture suspend count");
                    }
                    return process;
                }
                catch (Exception launchError)
                {
                    // Even a suspended child whose job membership could not be verified has an original handle.
                    try
                    {
                        if (Wait(process, 0) == WaitTimeout) KillProcess(process, StopCode);
                    }
                    catch (Exception cleanupError)
                    {
                        throw new InvalidOperationException(launchError.Message + ". Child cleanup unconfirmed. " + cleanupError.Message);
                    }
                    finally
                    {
                        process.Dispose();
                    }
                    throw;
                }
            }
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(jobList);
            GC.KeepAlive(job);
        }
    }

    private static bool IsAppContainer(IntPtr process)
    {
        SafeWaitHandle token;
        Require(OpenProcessToken(process, 8, out token), "OpenProcessToken(TOKEN_QUERY)");
        using (token)
        {
            int value, bytes;
            Require(GetTokenInformation(token, 29, out value, sizeof(int), out bytes), "GetTokenInformation(TokenIsAppContainer)");
            return value == 1;
        }
    }

    private static bool InJob(IntPtr process, IntPtr job)
    {
        bool member;
        Require(IsProcessInJob(process, job, out member), "IsProcessInJob");
        return member;
    }

    private static void CheckControl(SafeWaitHandle control, SafeWaitHandle job)
    {
        Check(!InJob(control.DangerousGetHandle(), job.DangerousGetHandle()), "Control process joined the test job");
        Check(Wait(control, 0) == WaitTimeout, "Unrelated synthetic control exited");
        GC.KeepAlive(job);
    }

    private static void KillProcess(SafeWaitHandle process, uint code)
    {
        Require(TerminateProcess(process, code), "TerminateProcess(original fixture handle)");
        CheckExit(process, code, ShutdownMs);
    }

    private static void CheckExit(SafeWaitHandle process, uint code, int timeoutMs)
    {
        Check(Wait(process, timeoutMs) == 0, "Fixture process exit was not signalled");
        uint observed;
        Require(GetExitCodeProcess(process, out observed), "GetExitCodeProcess");
        Check(observed == code, "Unexpected fixture exit code " + observed);
    }

    private static uint Wait(SafeWaitHandle process, int timeoutMs)
    {
        uint result = WaitForSingleObject(process, timeoutMs);
        Require(result != uint.MaxValue, "WaitForSingleObject");
        return result;
    }

    private static int SizeOf<T>() { return Marshal.SizeOf(typeof(T)); }
    private static void Check(bool success, string stage)
    {
        if (!success) throw new InvalidOperationException(stage);
    }
    private static void Require(bool success, string stage)
    {
        if (success) return;
        int error = Marshal.GetLastWin32Error();
        throw new Win32Exception(error, stage + " Win32=" + error);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBuffer, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupEx { public Startup Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32", SetLastError = true)]
    private static extern SafeWaitHandle CreateJobObject(IntPtr security, IntPtr name);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeWaitHandle job, int type, ref ExtendedLimits data, int bytes);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeWaitHandle job, int type, out ExtendedLimits data, int bytes, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool QueryInformationJobObject(SafeWaitHandle job, int type, out Accounting data, int bytes, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport("kernel32")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr bytes,
        IntPtr previous, IntPtr returned);
    [DllImport("kernel32")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inheritHandles, uint flags, IntPtr environment, IntPtr directory, ref StartupEx startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError = true)]
    private static extern uint ResumeThread(SafeWaitHandle thread);
    [DllImport("kernel32", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeWaitHandle process, int timeoutMs);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool GetExitCodeProcess(SafeWaitHandle process, out uint exitCode);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool TerminateJobObject(SafeWaitHandle job, uint exitCode);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool TerminateProcess(SafeWaitHandle process, uint exitCode);
    [DllImport("advapi32", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeWaitHandle token);
    [DllImport("advapi32", SetLastError = true)]
    private static extern bool GetTokenInformation(SafeWaitHandle token, int type, out int value, int bytes, out int returned);
}
