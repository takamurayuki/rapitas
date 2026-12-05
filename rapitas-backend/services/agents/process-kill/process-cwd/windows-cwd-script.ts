/**
 * process-cwd/windows-cwd-script
 *
 * The PowerShell script (with its C# reader) that reads other processes'
 * working directories from their PEB. Not responsible for launching it or for
 * deciding what to do with the result.
 *
 * NOTE: Task 1612 — Win32_Process has no cwd column. The read runs in a child
 * PowerShell so a bad pointer can never take the backend down, and the source
 * is embedded so the `bun build --compile` backend needs no extra file. It
 * only reads; no admin rights are needed for same-user processes.
 */

/** Environment variable carrying the comma-separated PIDs to read. */
export const CWD_PIDS_ENV = 'RAPITAS_CWD_PIDS';

// NOTE: Compiled by Windows PowerShell 5.1 (C# 5): no `out var`, no `?.`.
// PEB offsets are undocumented Windows internals; any mismatch yields null.
const SCRIPT = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class RapitasProcessCwd {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] buf, IntPtr size, out IntPtr got);
  [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, byte[] info, int size, out int used);

  static byte[] Mem(IntPtr h, long at, int size) {
    byte[] buf = new byte[size];
    IntPtr got;
    if (at == 0 || !ReadProcessMemory(h, new IntPtr(at), buf, new IntPtr(size), out got)) return null;
    return got.ToInt64() == size ? buf : null;
  }
  static long Ptr(IntPtr h, long at, int width) {
    byte[] b = Mem(h, at, width);
    if (b == null) return 0;
    return width == 8 ? BitConverter.ToInt64(b, 0) : (long)BitConverter.ToUInt32(b, 0);
  }
  public static string[] Read(int pid) {
    if (IntPtr.Size != 8) throw new PlatformNotSupportedException("64-bit host required");
    // PROCESS_QUERY_INFORMATION | PROCESS_VM_READ
    IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      long created, exited, kernel, user;
      int used;
      if (!GetProcessTimes(h, out created, out exited, out kernel, out user)) return null;
      byte[] wow = new byte[8];
      if (NtQueryInformationProcess(h, 26, wow, 8, out used) != 0) return null;
      long peb = BitConverter.ToInt64(wow, 0);
      int width = 4, paramsAt = 0x10, dirAt = 0x24, bufferAt = 4;
      if (peb == 0) {
        byte[] basic = new byte[48];
        if (NtQueryInformationProcess(h, 0, basic, 48, out used) != 0) return null;
        peb = BitConverter.ToInt64(basic, 8);
        width = 8; paramsAt = 0x20; dirAt = 0x38; bufferAt = 8;
      }
      if (peb == 0) return null;
      long parameters = Ptr(h, peb + paramsAt, width);
      if (parameters == 0) return null;
      // The target may be changing directory while we read: read the whole
      // path twice and let the caller accept it only when both reads agree.
      string first = Dir(h, parameters + dirAt, bufferAt, width);
      if (first == null) return null;
      string second = Dir(h, parameters + dirAt, bufferAt, width);
      if (second == null) return null;
      // Same unit as the process table: UTC .NET ticks cut to a multiple of 10.
      long ticks = DateTime.FromFileTimeUtc(created).Ticks;
      return new string[] { first, second, (ticks - ticks % 10).ToString() };
    } finally { CloseHandle(h); }
  }
  // Length and Buffer come from ONE read of the UNICODE_STRING, so they belong
  // to the same version of the field.
  static string Dir(IntPtr h, long at, int bufferAt, int width) {
    byte[] head = Mem(h, at, bufferAt + width);
    if (head == null) return null;
    int length = BitConverter.ToUInt16(head, 0);
    if (length == 0 || length % 2 != 0) return null;
    long buffer = width == 8 ? BitConverter.ToInt64(head, bufferAt) : (long)BitConverter.ToUInt32(head, bufferAt);
    byte[] text = Mem(h, buffer, length);
    return text == null ? null : Encoding.Unicode.GetString(text);
  }
}
'@
$unreadable = 0
$rows = @(foreach ($id in ($env:${CWD_PIDS_ENV} -split ',')) {
  $r = [RapitasProcessCwd]::Read([int]$id)
  if ($null -eq $r) { $unreadable++ } else { [pscustomobject]@{pid=[int]$id; cwd=$r[0]; check=$r[1]; birth=$r[2]} }
})
@{rows=$rows; unreadable=$unreadable} | ConvertTo-Json -Depth 3 -Compress
`;

/**
 * The script in the form `powershell.exe -EncodedCommand` takes.
 *
 * @returns Base64 of the UTF-16LE script / UTF-16LE の base64
 */
export function encodedCwdScript(): string {
  return Buffer.from(SCRIPT, 'utf16le').toString('base64');
}
