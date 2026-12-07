/**
 * windows-job-native
 *
 * Spawn-free Windows observations for auxiliary CLI ownership: the private
 * job's active process count through kernel32, and "this PID does not exist".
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
};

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
