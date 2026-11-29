param([int]$ProcessId, [string]$NameEnds, [string]$Dest)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public static class LockedCopy {
  const int SystemExtendedHandleInformation = 64;
  const uint PROCESS_DUP_HANDLE = 0x0040;
  const uint DUPLICATE_SAME_ACCESS = 0x2;
  [StructLayout(LayoutKind.Sequential)]
  struct ENTRY {
    public IntPtr Object;
    public IntPtr UniqueProcessId;
    public IntPtr HandleValue;
    public uint GrantedAccess;
    public ushort CreatorBackTraceIndex;
    public ushort ObjectTypeIndex;
    public uint HandleAttributes;
    public uint Reserved;
  }
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr info, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr src, IntPtr srcHandle, IntPtr dst, out IntPtr dstHandle, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern int GetFinalPathNameByHandle(IntPtr h, System.Text.StringBuilder buf, int len, int flags);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadFile(IntPtr h, byte[] buf, int n, out int read, IntPtr ov);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetFilePointerEx(IntPtr h, long dist, out long next, uint method);
  public static string Copy(int pid, string nameEnds, string dest) {
    int size = 1 << 20;
    IntPtr buf = IntPtr.Zero;
    int status = 0;
    int needed;
    for (int i = 0; i < 8; i++) {
      if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
      buf = Marshal.AllocHGlobal(size);
      status = NtQuerySystemInformation(SystemExtendedHandleInformation, buf, size, out needed);
      if (status == 0) break;
      size = Math.Max(needed, size * 2);
    }
    if (status != 0) return "query-failed " + status;
    long count = Marshal.ReadInt64(buf);
    int entrySize = Marshal.SizeOf(typeof(ENTRY));
    IntPtr proc = OpenProcess(PROCESS_DUP_HANDLE, false, pid);
    if (proc == IntPtr.Zero) return "open-process-failed " + Marshal.GetLastWin32Error();
    IntPtr self = new IntPtr(-1);
    string found = "";
    for (long i = 0; i < count; i++) {
      ENTRY e = (ENTRY)Marshal.PtrToStructure(buf + 16 + (int)(i * entrySize), typeof(ENTRY));
      if (e.UniqueProcessId.ToInt64() != pid) continue;
      IntPtr dup;
      if (!DuplicateHandle(proc, e.HandleValue, self, out dup, 0, false, DUPLICATE_SAME_ACCESS)) continue;
      var sb = new System.Text.StringBuilder(1024);
      int n = GetFinalPathNameByHandle(dup, sb, sb.Capacity, 0);
      string path = n > 0 ? sb.ToString() : "";
      if (path.EndsWith(nameEnds, StringComparison.OrdinalIgnoreCase)) {
        long next;
        SetFilePointerEx(dup, 0, out next, 0);
        using (var fs = new FileStream(dest, FileMode.Create, FileAccess.Write)) {
          byte[] block = new byte[1 << 20];
          int read;
          while (ReadFile(dup, block, block.Length, out read, IntPtr.Zero) && read > 0) {
            fs.Write(block, 0, read);
            if (read < block.Length) break;
          }
        }
        found = path;
        CloseHandle(dup);
        break;
      }
      CloseHandle(dup);
    }
    CloseHandle(proc);
    Marshal.FreeHGlobal(buf);
    return found.Length == 0 ? "not-found" : found;
  }
}
"@
$r = [LockedCopy]::Copy($ProcessId, $NameEnds, $Dest)
"RESULT $r"
if (Test-Path $Dest) { "SIZE $((Get-Item $Dest).Length)" }
