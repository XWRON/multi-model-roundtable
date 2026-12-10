$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public sealed class RoundtableBrowserJob : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public Limits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
        public short Show, ReservedCount;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr value, int size, out uint returned);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
        bool inheritHandles, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    IntPtr job;
    IntPtr root;
    public uint Pid { get; private set; }

    static Win32Exception Error(string action) {
        int code = Marshal.GetLastWin32Error();
        return new Win32Exception(code, action + " (Win32 " + code + ")");
    }

    static string Quote(string value) {
        return "\"" + Regex.Replace(value, @"(\\*)""|(\\+)$",
            match => match.Groups[1].Success ? match.Groups[1].Value + match.Groups[1].Value + "\\\""
                : match.Value + match.Value) + "\"";
    }

    public RoundtableBrowserJob(string exe, string[] args, string cwd) {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Error("CreateJobObject");
        try {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)))
                throw Error("SetInformationJobObject");
            var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)) };
            var command = new StringBuilder(Quote(exe));
            foreach (string arg in args) command.Append(" ").Append(Quote(arg));
            ProcessInfo info;
            // Create suspended so no process can be launched outside this job before assignment.
            if (!CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, false, 0x08000004,
                IntPtr.Zero, cwd, ref startup, out info)) throw Error("CreateProcess");
            root = info.Process;
            Pid = info.Pid;
            try {
                if (!AssignProcessToJobObject(job, root)) throw Error("AssignProcessToJobObject");
                if (ResumeThread(info.Thread) == uint.MaxValue) throw Error("ResumeThread");
            } catch {
                TerminateProcess(root, 1); // Exact handle of the process we created.
                throw;
            } finally {
                CloseHandle(info.Thread);
            }
        } catch {
            Dispose();
            throw;
        }
    }

    public bool RootAlive() {
        uint state = WaitForSingleObject(root, 0);
        if (state == uint.MaxValue) throw Error("WaitForSingleObject");
        return state == 258;
    }

    public void StopRoot() {
        if (RootAlive() && !TerminateProcess(root, 1)) throw Error("TerminateProcess root");
        if (WaitForSingleObject(root, 5000) != 0) throw new TimeoutException("Browser root did not exit");
    }

    public ulong[] Members() {
        for (int size = 1024; size <= 1024 * 1024; size *= 2) {
            var buffer = Marshal.AllocHGlobal(size);
            try {
                uint returned;
                if (!QueryInformationJobObject(job, 3, buffer, size, out returned)) {
                    if (Marshal.GetLastWin32Error() == 234) continue;
                    throw Error("QueryInformationJobObject");
                }
                int assigned = Marshal.ReadInt32(buffer);
                int visible = Marshal.ReadInt32(buffer, 4);
                if (assigned != visible) continue;
                var ids = new ulong[visible];
                for (int i = 0; i < visible; ++i)
                    ids[i] = unchecked((ulong)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                return ids;
            } finally {
                Marshal.FreeHGlobal(buffer);
            }
        }
        throw new InvalidOperationException("Unable to enumerate all browser job members");
    }

    public void Stop() {
        if (Members().Length != 0 && !TerminateJobObject(job, 1))
            throw Error("TerminateJobObject");
        var elapsed = System.Diagnostics.Stopwatch.StartNew();
        while (Members().Length != 0) {
            if (elapsed.ElapsedMilliseconds > 8000) throw new TimeoutException("The browser job still has live processes");
            Thread.Sleep(40);
        }
    }

    public void Dispose() {
        if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
        if (root != IntPtr.Zero) { CloseHandle(root); root = IntPtr.Zero; }
    }
}
'@

$request = [Console]::ReadLine()
if ($null -eq $request) { exit 0 }
$request = $request | ConvertFrom-Json
$job = $null
$acknowledged = $false
try {
    $job = [RoundtableBrowserJob]::new($request.exe, [string[]]$request.args, $request.cwd)
    [Console]::WriteLine((@{ pid = $job.Pid } | ConvertTo-Json -Compress))
    while ($null -ne ($command = [Console]::ReadLine())) {
        if ($command -eq 'status' -or $command -eq 'stop-root') {
            if ($command -eq 'stop-root') { $job.StopRoot() }
            [Console]::WriteLine((@{ rootAlive = $job.RootAlive(); members = @($job.Members()) } | ConvertTo-Json -Compress))
        } elseif ($command -eq 'close') {
            $before = @($job.Members())
            $job.Stop()
            [Console]::WriteLine((@{ before = $before; remaining = @($job.Members()) } | ConvertTo-Json -Compress))
            $acknowledged = $true
            break
        } else {
            throw "Unknown browser job command"
        }
    }
} finally {
    if ($null -ne $job) {
        try {
            if (!$acknowledged) {
                # EOF handles an abandoned control channel while the supervisor is still running.
                $job.Stop()
                $work = [IO.Path]::GetFullPath($request.cwd)
                $entry = Get-Item -LiteralPath $work -Force -ErrorAction SilentlyContinue
                if ($null -ne $entry) {
                    if ([IO.Path]::GetDirectoryName($work) -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
                        [IO.Path]::GetFileName($work) -cnotmatch '^roundtable-browser-[A-Za-z0-9]{6}$' -or
                        ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                        throw "Refusing to remove unverified test temp directory"
                    }
                    for ($attempt = 1; $attempt -le 30; ++$attempt) {
                        try {
                            if (Test-Path -LiteralPath $work) {
                                Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction Stop
                            }
                            break
                        } catch {
                            if ($attempt -eq 30) {
                                [IO.File]::WriteAllText((Join-Path $work 'job-cleanup-error.txt'), $_.ToString())
                                throw
                            }
                            Start-Sleep -Milliseconds 150
                        }
                    }
                }
            }
        } finally {
            $job.Dispose()
        }
    }
}
