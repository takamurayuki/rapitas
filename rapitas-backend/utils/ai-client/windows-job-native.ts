/**
 * windows-job-native
 *
 * Spawn-free Windows observations for auxiliary CLI ownership: the private
 * job's active process count through kernel32, a live process's birth time,
 * and "this PID does not exist".
 * Not responsible for deciding what an observation means, nor for stopping
 * anything; callers fall back to the PowerShell helpers whenever this returns
 * no answer.
 *
 * Why: every auxiliary CLI call started up to three PowerShell processes
 * (~0.4 s CPU each, two of them recompiling windows-aux-job.cs) only to read
 * these facts (measured 2026-12-07 under a 100% CPU host).
 */
import type { WindowsJobObservation } from './windows-aux-job';

const JOB_OBJECT_QUERY = 0x0004;
const ERROR_FILE_NOT_FOUND = 2;
const JOB_OBJECT_BASIC_ACCOUNTING = 1;
// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: four LARGE_INTEGERs, then PageFaults,
// TotalProcesses, ActiveProcesses, TerminatedProcesses (DWORD each).
const ACCOUNTING_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;

type Kernel32 = {
  OpenJobObjectW: (access: number, inherit: number, name: unknown) => unknown;
  QueryInformationJobObject: (
    job: unknown,
    kind: number,
    info: unknown,
    size: number,
    returned: unknown,
  ) => number;
  CloseHandle: (handle: unknown) => number;
  GetLastError: () => number;
  OpenProcess: (access: number, inherit: number, pid: number) => unknown;
  GetProcessTimes: (
    process: unknown,
    creation: unknown,
    exit: unknown,
    kernel: unknown,
    user: unknown,
  ) => number;
  GetExitCodeProcess: (process: unknown, code: unknown) => number;
};

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
// FILETIME counts 100 ns from 1601-01-01; .NET ticks count 100 ns from 0001-01-01.
const FILETIME_TO_DOTNET_TICKS = 504_911_232_000_000_000n;

let kernel32: Kernel32 | null | undefined;
let toPtr: ((view: ArrayBufferView) => unknown) | undefined;

/** Load kernel32 once; null when this runtime has no bun:ffi or is not Windows. */
function load(): Kernel32 | null {
  if (kernel32 !== undefined) return kernel32;
  kernel32 = null;
  if (process.platform !== 'win32') return null;
  try {
    // bun:ffi exists only under Bun, so it is required lazily rather than imported.
    const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof import('bun:ffi');
    const lib = dlopen('kernel32.dll', {
      OpenJobObjectW: { args: [FFIType.u32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
      QueryInformationJobObject: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetProcessTimes: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      GetExitCodeProcess: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    toPtr = ptr as (view: ArrayBufferView) => unknown;
    kernel32 = lib.symbols as unknown as Kernel32;
  } catch {
    kernel32 = null;
  }
  return kernel32;
}

/**
 * Read the private job of an auxiliary launch directly from kernel32.
 *
 * @param token - Launch token (validated UUID) / 起動トークン
 * @returns The observation, or null when it cannot be read this way (use PowerShell) / 観測結果（読めなければ null）
 */
export function queryAuxJobNative(token: string): WindowsJobObservation | null {
  const k = load();
  if (!k || !toPtr) return null;
  try {
    // Same name as windows-aux-job.cs (Local\RapitasAux-<guid "D">).
    const name = Buffer.from(`Local\\RapitasAux-${token.toLowerCase()}\0`, 'utf16le');
    const job = k.OpenJobObjectW(JOB_OBJECT_QUERY, 0, toPtr(name));
    if (!job) {
      // NOTE: only "no such object" is absence; any other failure is not evidence.
      return k.GetLastError() === ERROR_FILE_NOT_FOUND ? { kind: 'absent' } : null;
    }
    try {
      const info = new Uint8Array(ACCOUNTING_SIZE);
      const ok = k.QueryInformationJobObject(
        job,
        JOB_OBJECT_BASIC_ACCOUNTING,
        toPtr(info),
        ACCOUNTING_SIZE,
        null,
      );
      if (!ok) return null;
      const active = new DataView(info.buffer).getUint32(ACTIVE_PROCESSES_OFFSET, true);
      return { kind: 'present', activeProcesses: active };
    } finally {
      k.CloseHandle(job);
    }
  } catch {
    return null;
  }
}

/**
 * Read a running process's creation time in the form the PowerShell helper
 * reports it (`CreationDate.ToUniversalTime().Ticks`), so identities recorded
 * by either path compare equal.
 *
 * NOTE: WMI's CreationDate carries microseconds, so the 100 ns FILETIME is
 * truncated to a multiple of 10 ticks to match (checked against live PIDs).
 *
 * @param pid - Process id / PID
 * @returns Birth ticks as a decimal string, or null when it cannot be read this way (use PowerShell) / 起動時刻（読めなければ null）
 */
export function processBirthNative(pid: number): string | null {
  const k = load();
  if (!k || !toPtr) return null;
  try {
    const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (!handle) return null;
    try {
      // An exited process stays openable while anyone holds a handle; leave
      // that case to PowerShell rather than report it as running.
      const code = new Uint32Array(1);
      if (!k.GetExitCodeProcess(handle, toPtr(code)) || code[0] !== STILL_ACTIVE) return null;
      const times = new BigUint64Array(4);
      const ok = k.GetProcessTimes(
        handle,
        toPtr(times.subarray(0, 1)),
        toPtr(times.subarray(1, 2)),
        toPtr(times.subarray(2, 3)),
        toPtr(times.subarray(3, 4)),
      );
      if (!ok || times[0] === 0n) return null;
      const ticks = times[0] + FILETIME_TO_DOTNET_TICKS;
      return (ticks - (ticks % 10n)).toString();
    } finally {
      k.CloseHandle(handle);
    }
  } catch {
    return null;
  }
}

/**
 * Whether the OS denies that a PID exists (signal 0, no process started).
 *
 * @param pid - Process id / PID
 * @returns True only on ESRCH; a live or inaccessible PID is false / 存在しないと OS が答えたときだけ true
 */
export function pidIsAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
