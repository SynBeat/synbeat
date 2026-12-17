// Trusted Windows broker. Build with the in-box .NET Framework compiler.
// No shell is used to launch the executor. Creation-time Job assignment removes
// the orphan window between CreateProcess and AssignProcessToJobObject.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

internal static class ProcessHost {
    static readonly object OutputLock = new object();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    static readonly SecurityIdentifier User = WindowsIdentity.GetCurrent().User;
    static readonly SecurityIdentifier SystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
    static readonly SecurityIdentifier AdminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
    static IntPtr job = IntPtr.Zero;
    static int stopping;
    static string reason;
    static void Emit(object value) { lock(OutputLock) { Console.Out.WriteLine(Json.Serialize(value)); Console.Out.Flush(); } }
    static void Check(bool success, string operation) { if(!success) { int code = Marshal.GetLastWin32Error(); throw new Win32Exception(code, operation + " (Win32 " + code + "): " + new Win32Exception(code).Message); } }
    static string FailureMessage(Exception error) {
        if(error is PathTooLongException) return "Windows 本机执行路径过长。请缩短工作空间或应用安装路径后重试。" + error.Message;
        var native = error as Win32Exception;
        return native != null && native.NativeErrorCode == 206 ? "Windows 错误 206：路径或命令行过长，请缩短工作目录、应用安装路径或命令参数后重试。" : error.Message;
    }
    static string Text(Dictionary<string, object> c, string key) { object v; return c.TryGetValue(key, out v) && v != null ? (string)v : null; }
    static string[] Strings(Dictionary<string, object> c, string key) { object v; return c.TryGetValue(key, out v) && v != null ? ((IEnumerable)v).Cast<object>().Select(x => (string)x).ToArray() : new string[0]; }
    static bool Reparse(string path) { return (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0; }
    static bool NameSurrogate(SafeFileHandle handle) {
        FILE_ATTRIBUTE_TAG_INFO tag;
        Check(GetFileInformationByHandleEx(handle, 9, out tag, (uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO))), "Inspect reparse tag");
        return (tag.Tag & 0x20000000) != 0;
    }
    static bool NameSurrogate(string path) {
        if(!Reparse(path))return false;
        using(var handle=CreateFile(path.StartsWith(@"\\?\")?path:@"\\?\"+path,0,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero)){
            if(handle.IsInvalid)throw new Win32Exception(Marshal.GetLastWin32Error(),"Inspect directory reparse tag");
            return NameSurrogate(handle);
        }
    }
    static string DirectoryPath(string path) {
        if(String.IsNullOrEmpty(path) || !Path.IsPathRooted(path) || path.StartsWith(@"\\")) throw new Exception("Only absolute local paths are supported.");
        path = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        if(!Directory.Exists(path) || Path.GetPathRoot(path).TrimEnd('\\') == path) throw new Exception("Expected a non-root directory.");
        for(string at = path; !String.IsNullOrEmpty(at); at = Path.GetDirectoryName(at)) if(NameSurrogate(at)) throw new Exception("Directory link in trusted directory path.");
        return path;
    }
    static void Private(string path) {
        path = DirectoryPath(path);
        // Never take ownership or silently repair a directory belonging to somebody else.
        var old = Directory.GetAccessControl(path);
        if(!old.GetOwner(typeof(SecurityIdentifier)).Equals(User)) throw new Exception("Private directory has a different owner.");
        var acl = new DirectorySecurity();
        acl.SetOwner(User); acl.SetAccessRuleProtection(true, false);
        foreach(var sid in new [] { User, SystemSid, AdminSid }) acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        Directory.SetAccessControl(path, acl);
        CheckPrivate(path);
    }
    static void CheckPrivate(string path) {
        if(Reparse(path)) throw new Exception("Private storage cannot be a reparse point.");
        FileSystemSecurity acl = Directory.Exists(path) ? (FileSystemSecurity)Directory.GetAccessControl(path) : File.GetAccessControl(path);
        if(!acl.GetOwner(typeof(SecurityIdentifier)).Equals(User)) throw new Exception("Private storage has a different owner.");
        foreach(FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
            if(rule.AccessControlType == AccessControlType.Allow && !rule.IdentityReference.Equals(User) && !rule.IdentityReference.Equals(SystemSid) && !rule.IdentityReference.Equals(AdminSid)) throw new Exception("Private storage grants another principal access.");
        }
    }
    // Windows command-line quoting, including embedded quotes and trailing slashes.
    static string Quote(string value) {
        var s = new StringBuilder("\""); int slashes = 0;
        foreach(char ch in value) {
            if(ch == '\\') { slashes++; continue; }
            if(ch == '"') { s.Append('\\', slashes * 2 + 1); s.Append(ch); }
            else { s.Append('\\', slashes); s.Append(ch); }
            slashes = 0;
        }
        s.Append('\\', slashes * 2); return s.Append('"').ToString();
    }
    static FileStream Pipe(out IntPtr childEnd, bool input) {
        var sa = new SECURITY_ATTRIBUTES { Length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), Inherit = true };
        IntPtr read, write; Check(CreatePipe(out read, out write, ref sa, 0), "Create stdio pipe");
        IntPtr parent = input ? write : read; childEnd = input ? read : write;
        Check(SetHandleInformation(parent, 1, 0), "Protect broker handle");
        return new FileStream(new SafeFileHandle(parent, true), input ? FileAccess.Write : FileAccess.Read, 4096, false);
    }
    static Task Pump(Stream input, string type) { return Task.Run(() => { var bytes = new byte[8192]; int n; try { while((n = input.Read(bytes, 0, bytes.Length)) > 0) Emit(new { type = type, data = Convert.ToBase64String(bytes, 0, n) }); } finally { input.Dispose(); } }); }
    static void Stop(string why) { if(Interlocked.Exchange(ref stopping, 1) == 0) { reason = why; if(job != IntPtr.Zero) TerminateJobObject(job, 130); } }
    static void DrainJob() {
        Check(TerminateJobObject(job, 130), "Terminate executor job");
        var deadline = System.Diagnostics.Stopwatch.StartNew();
        while(true) {
            JOB_ACCOUNTING accounting;
            Check(QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(JOB_ACCOUNTING)), IntPtr.Zero), "Inspect executor job");
            if(accounting.ActiveProcesses == 0) return;
            if(deadline.ElapsedMilliseconds >= 5000) throw new TimeoutException("Executor process tree did not stop.");
            Thread.Sleep(10);
        }
    }
    static int Run(Dictionary<string, object> config) {
        IntPtr attrs = IntPtr.Zero, handles = IntPtr.Zero, envPtr = IntPtr.Zero, jobs = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        IntPtr stdin = IntPtr.Zero, stdout = IntPtr.Zero, stderr = IntPtr.Zero;
        FileStream writer = null; Timer timer = null;
        var inputs = new BlockingCollection<byte[]>(16);
        // Control remains independent of child stdin, including during startup.
        Task.Run(() => { try { string line; while((line = Console.In.ReadLine()) != null) {
            var message = Json.Deserialize<Dictionary<string, object>>(line);
            if(Text(message, "type") == "input") {
                byte[] bytes = Convert.FromBase64String(Text(message, "data"));
                if(bytes.Length > 4 * 1024 * 1024 || !inputs.TryAdd(bytes)) { Stop("cancelled"); return; }
            }
            else if(Text(message, "type") == "end") inputs.CompleteAdding();
            else { Stop("cancelled"); return; }
        } Stop("cancelled"); } catch { Stop("cancelled"); } });
        try {
            string executable = Text(config, "executable"), cwd = Text(config, "cwd");
            if(String.IsNullOrEmpty(cwd) || !Path.IsPathRooted(cwd) || !Directory.Exists(cwd)) throw new Exception("Invalid working directory.");
            if(cwd.Length >= 260) throw new PathTooLongException("Windows 进程工作目录过长，请选择路径较短的工作空间或子目录。");
            if(!Path.IsPathRooted(executable) || !File.Exists(executable) || Reparse(executable)) throw new Exception("Invalid trusted executable.");
            var env = ((Dictionary<string, object>)config["env"]).ToDictionary(x => x.Key, x => (string)x.Value, StringComparer.OrdinalIgnoreCase);
            int timeout = Convert.ToInt32(config["timeoutMs"]);
            if(timeout < 0 || timeout > 86400000) throw new Exception("Invalid timeout.");
            Emit(new { type = "startup", stage = "process" });
            if(stopping != 0) throw new OperationCanceledException("Windows 本机执行准备已取消。");
            job = CreateJobObject(IntPtr.Zero, null); Check(job != IntPtr.Zero, "Create job");
            var limits = new JOB_LIMITS(); limits.Basic.LimitFlags = 0x2000; // KILL_ON_JOB_CLOSE; no breakaway.
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)), "Set job limits");
            writer = Pipe(out stdin, true); var reader = Pipe(out stdout, false); var errors = Pipe(out stderr, false);
            IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            attrs = Marshal.AllocHGlobal(size); Check(InitializeProcThreadAttributeList(attrs, 2, 0, ref size), "Initialize attributes");
            jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, job);
            Check(UpdateProcThreadAttribute(attrs, 0, (IntPtr)0x2000D, jobs, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "Assign job at process creation");
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3); Marshal.WriteIntPtr(handles, stdin); Marshal.WriteIntPtr(handles, IntPtr.Size, stdout); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, stderr);
            Check(UpdateProcThreadAttribute(attrs, 0, (IntPtr)0x20002, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero), "Restrict inherited handles");
            var si = new STARTUPINFOEX(); si.Startup.Size = Marshal.SizeOf(si); si.Attributes = attrs; si.Startup.Flags = 0x100; si.Startup.Input = stdin; si.Startup.Output = stdout; si.Startup.Error = stderr;
            var argv = Strings(config, "args");
            var command = new StringBuilder(Path.GetFileName(executable).Equals("cmd.exe", StringComparison.OrdinalIgnoreCase) && argv.Length == 4 && argv[0] == "/d" && argv[1] == "/s" && argv[2] == "/c" ? Quote(executable) + " /d /s /c \"" + argv[3] + "\"" : String.Join(" ", new [] { executable }.Concat(argv).Select(Quote)));
            string block = String.Join("\0", env.OrderBy(x => x.Key, StringComparer.OrdinalIgnoreCase).Select(x => x.Key + "=" + x.Value)) + "\0\0";
            envPtr = Marshal.StringToHGlobalUni(block);
            Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x00080000 | 0x00000400 | 0x00000004 | 0x08000000, envPtr, cwd, ref si, out pi), "Create owned process");
            bool inJob; Check(IsProcessInJob(pi.Process, job, out inJob), "Inspect process job");
            if(!inJob) throw new Exception("Executor was not created in the owned job.");
            CloseHandle(stdin); stdin = IntPtr.Zero; CloseHandle(stdout); stdout = IntPtr.Zero; CloseHandle(stderr); stderr = IntPtr.Zero;
            var output = Pump(reader, "stdout"); var error = Pump(errors, "stderr");
            if(stopping != 0) throw new OperationCanceledException("Windows 本机执行准备已取消。");
            Check(ResumeThread(pi.Thread) != 0xffffffff, "Resume owned process");
            Emit(new { type = "ready", pid = pi.ProcessId, isolation = "inherited", job = true, jobAssignment = "at-create" });
            if(timeout > 0) timer = new Timer(_ => Stop("timeout"), null, timeout, Timeout.Infinite);
            // A child that stops reading stdin must not prevent Stop or owner EOF from
            // reaching the Job controller. Bound the independent input writer queue.
            Task.Run(() => { try {
                foreach(var bytes in inputs.GetConsumingEnumerable()) { writer.Write(bytes,0,bytes.Length); writer.Flush(); }
                writer.Close();
            } catch { Stop("cancelled"); } });
            Check(WaitForSingleObject(pi.Process, 0xffffffff) == 0, "Wait for executor");
            uint exit; Check(GetExitCodeProcess(pi.Process, out exit), "Read exit code");
            // Descendants cannot retain inherited streams or keep running after the executor exits.
            DrainJob();
            if(!Task.WaitAll(new [] { output, error }, 5000)) throw new TimeoutException("Executor output did not close.");
            Emit(new { type = "finished", exitCode = (int)exit, reason = reason, treeStopped = true });
            return 0;
        } catch(Exception e) {
            // Report the original launch/execution failure.
            Emit(new { type = "error", message = FailureMessage(e) }); return 1;
        } finally {
            Interlocked.Exchange(ref stopping, 1); if(timer != null) timer.Dispose();
            if(job != IntPtr.Zero) { TerminateJobObject(job, 130); CloseHandle(job); job = IntPtr.Zero; }
            // A failure before assignment must also reap the suspended child.
            if(pi.Process != IntPtr.Zero) { TerminateProcess(pi.Process, 130); CloseHandle(pi.Process); }
            if(pi.Thread != IntPtr.Zero) CloseHandle(pi.Thread);
            foreach(var h in new [] { stdin, stdout, stderr }) if(h != IntPtr.Zero) CloseHandle(h);
            if(writer != null) writer.Dispose();
            if(attrs != IntPtr.Zero) { DeleteProcThreadAttributeList(attrs); Marshal.FreeHGlobal(attrs); }
            foreach(var h in new [] { handles, envPtr, jobs }) if(h != IntPtr.Zero) Marshal.FreeHGlobal(h);
        }
    }
    static int Main(string[] args) {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            if(args.Length == 2 && args[0] == "private") { Private(args[1]); return 0; }
            if(args.Length == 2 && args[0] == "check-private") { CheckPrivate(args[1]); return 0; }
            if(args.Length != 1 || args[0] != "command") throw new Exception("Invalid broker mode.");
            return Run(Json.Deserialize<Dictionary<string, object>>(Console.In.ReadLine()));
        } catch(PathTooLongException e) { Emit(new { type = "error", message = "Windows 本机执行路径过长。请缩短工作空间或应用安装路径后重试。" + e.Message }); return 1;
        } catch(Win32Exception e) { Emit(new { type = "error", message = e.NativeErrorCode == 206 ? "Windows 错误 206：路径或命令行过长，请缩短工作目录、应用安装路径或命令参数后重试。" : e.Message }); return 1;
        } catch(Exception e) { Emit(new { type = "error", message = e.Message }); return 1; }
    }
    [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int Length; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int Size; public string Reserved, Desktop, Title; public int X,Y,XSize,YSize,XChars,YChars,Fill,Flags; public short Show,ReservedSize; public IntPtr ReservedBytes,Input,Output,Error; }
    [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr Process,Thread; public int ProcessId,ThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMITS { public long ProcessTime,JobTime; public uint LimitFlags; public UIntPtr MinWorkingSet,MaxWorkingSet; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint Priority,Scheduling; }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct JOB_LIMITS { public BASIC_LIMITS Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemory,JobMemory,PeakProcessMemory,PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)] struct JOB_ACCOUNTING { public long TotalUserTime,TotalKernelTime,ThisPeriodTotalUserTime,ThisPeriodTotalKernelTime; public uint TotalPageFaultCount,TotalProcesses,ActiveProcesses,TotalTerminatedProcesses; }
    [StructLayout(LayoutKind.Sequential)] struct FILE_ATTRIBUTE_TAG_INFO { public uint Attributes,Tag; }
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read,out IntPtr write,ref SECURITY_ATTRIBUTES sa,int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr h,uint mask,uint flags);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app,StringBuilder command,IntPtr processSa,IntPtr threadSa,bool inherit,uint flags,IntPtr environment,string cwd,ref STARTUPINFOEX si,out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr attribute,IntPtr value,IntPtr size,IntPtr previous,IntPtr returnedSize);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int type,ref JOB_LIMITS limits,uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int type,out JOB_ACCOUNTING accounting,uint size,IntPtr returnedSize);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process,uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle,uint ms);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr sa,uint disposition,uint flags,IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle file,int type,out FILE_ATTRIBUTE_TAG_INFO info,uint size);
}
