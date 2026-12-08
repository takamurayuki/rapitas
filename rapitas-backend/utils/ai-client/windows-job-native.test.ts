/**
 * windows-job-native tests
 *
 * The direct kernel32 job query must agree with the PowerShell helper it
 * short-circuits (absent / present with the real active count), and the
 * PowerShell path must still run whenever the direct query cannot answer.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { observeWindowsAuxJob } from './windows-aux-job';
import { pidIsAbsent, processBirthNative, queryAuxJobNative } from './windows-job-native';

describe.skipIf(process.platform !== 'win32')(
  'observeWindowsAuxJob prefers the direct query',
  () => {
    test('a direct answer is used without starting PowerShell', async () => {
      let fallbacks = 0;
      const result = await observeWindowsAuxJob(randomUUID(), {
        native: () => ({ kind: 'present', activeProcesses: 2 }),
        powershell: async () => {
          fallbacks++;
          return { kind: 'absent' };
        },
      });
      expect(result).toEqual({ kind: 'present', activeProcesses: 2 });
      expect(fallbacks).toBe(0);
    });

    test('no direct answer falls back to PowerShell', async () => {
      let fallbacks = 0;
      const result = await observeWindowsAuxJob(randomUUID(), {
        native: () => null,
        powershell: async () => {
          fallbacks++;
          return { kind: 'present', activeProcesses: 1 };
        },
      });
      expect(result).toEqual({ kind: 'present', activeProcesses: 1 });
      expect(fallbacks).toBe(1);
    });
  },
);

describe.skipIf(process.platform !== 'win32')('queryAuxJobNative on Windows', () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill();
  });

  test('a job that was never created is absent', () => {
    expect(queryAuxJobNative(randomUUID())).toEqual({ kind: 'absent' });
  });

  test('a live job reports its real active process count', async () => {
    const { dlopen, FFIType, ptr } = await import('bun:ffi');
    const k32 = dlopen('kernel32.dll', {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const token = randomUUID();
    const name = Buffer.from(`Local\\RapitasAux-${token}\0`, 'utf16le');
    const job = k32.symbols.CreateJobObjectW(null, ptr(name));
    expect(job).not.toBeNull();
    try {
      expect(queryAuxJobNative(token)).toEqual({ kind: 'present', activeProcesses: 0 });
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      children.push(child);
      // PROCESS_SET_QUOTA | PROCESS_TERMINATE, the rights AssignProcessToJobObject needs.
      const handle = k32.symbols.OpenProcess(0x0100 | 0x0001, 0, child.pid!);
      expect(handle).not.toBeNull();
      expect(k32.symbols.AssignProcessToJobObject(job, handle)).not.toBe(0);
      k32.symbols.CloseHandle(handle);
      expect(queryAuxJobNative(token)).toEqual({ kind: 'present', activeProcesses: 1 });
    } finally {
      k32.symbols.CloseHandle(job);
      k32.close();
    }
    expect(queryAuxJobNative(token)).toEqual({ kind: 'absent' });
  });

  test('pidIsAbsent: only a PID the OS denies existing is absent', () => {
    expect(pidIsAbsent(process.pid)).toBe(false);
    expect(pidIsAbsent(2 ** 30)).toBe(true);
  });
});

describe.skipIf(process.platform !== 'win32')('processBirthNative on Windows', () => {
  test('matches the birth PowerShell reports, so stored identities still compare equal', async () => {
    const script = `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${process.pid}').CreationDate.ToUniversalTime().Ticks.ToString()`;
    const viaPowerShell = await new Promise<string>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true },
        (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
      );
    });
    expect(viaPowerShell).toMatch(/^\d+$/);
    expect(processBirthNative(process.pid)).toBe(viaPowerShell);
  }, 30_000);

  test('a PID it cannot open gives no answer rather than a guess', () => {
    expect(processBirthNative(2 ** 30)).toBeNull();
  });

  test('an exited process still held open gives no answer', async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const { dlopen, FFIType } = await import('bun:ffi');
    const k32 = dlopen('kernel32.dll', {
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    // Holding a handle keeps the exited process object (and its PID) alive.
    const handle = k32.symbols.OpenProcess(0x1000, 0, child.pid!);
    try {
      await new Promise((r) => child.once('exit', r));
      expect(processBirthNative(child.pid!)).toBeNull();
    } finally {
      k32.symbols.CloseHandle(handle);
      k32.close();
    }
  });
});
