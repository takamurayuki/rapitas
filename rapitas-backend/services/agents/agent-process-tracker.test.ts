/**
 * agent-process-tracker.test
 *
 * Unit tests for registerProcess / unregisterProcess / countLiveTrackedProcesses /
 * clearAllPidFiles (the kill paths are in agent-process-tracker.kill.test.ts). All fs and child_process access is
 * mocked — no real processes or files are ever touched.
 *
 * NOTE: mock.module is process-global in bun:test, so both mocks below spread
 * the real module's exports and only override the specific functions the
 * source file (agent-process-tracker.ts) actually calls, keeping every other
 * export intact for any other module that happens to load in this process.
 *
 * NOTE: agent-process-tracker.ts branches on process.platform === 'win32' for
 * isProcessAlive/isListeningOnBackendPort/cleanupZombieProcesses/
 * killProcessTreeSafely, and every mock above (tasklist/netstat/taskkill/
 * PowerShell snapshot output) is shaped for the win32 branch only. Without
 * pinning process.platform, this file passes locally (Windows dev machine)
 * but on Linux CI it silently falls through to the POSIX branch — a REAL,
 * unmocked process.kill(pid, 0/'SIGKILL') against test PIDs like 1000/2300 —
 * which is both wrong (bypasses every mock) and unsafe (task #869).
 */
import { describe, test, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import { join } from 'path';
import * as realFs from 'fs';
import * as realChildProcess from 'child_process';

const existsSyncMock = mock((_path: string) => false);
const mkdirSyncMock = mock((_path: string, _opts?: unknown): string | undefined => undefined);
const writeFileSyncMock = mock((_path: string, _data: string, _enc?: string): void => undefined);
const unlinkSyncMock = mock((_path: string): void => undefined);
const readdirSyncMock = mock((_path: string): string[] => []);
const readFileSyncMock = mock((_path: string, _enc?: string): string => '');

mock.module('fs', () => ({
  ...realFs,
  existsSync: existsSyncMock,
  mkdirSync: mkdirSyncMock,
  writeFileSync: writeFileSyncMock,
  unlinkSync: unlinkSyncMock,
  readdirSync: readdirSyncMock,
  readFileSync: readFileSyncMock,
}));

/** Result script for a mocked exec command: a literal stdout string, or an Error to throw (simulates a non-zero exit). */
type ExecOutcome = string | Error;

let tasklistOutcome: ExecOutcome = 'INFO: No tasks are running which match the specified criteria.';
let netstatOutcome: ExecOutcome = new Error('findstr: no match (exit 1)');
let taskkillOutcome: ExecOutcome = '';
// Empty JSON array = "snapshot enumeration returned nothing" — descendants/orphan
// sweep finds no extra targets, keeping the legacy single-pid expectations valid.
let snapshotOutcome: ExecOutcome = '[]';

function resolveExecOutcome(outcome: ExecOutcome): string {
  if (outcome instanceof Error) throw outcome;
  return outcome;
}

// NOTE: Takes the outcome as a parameter so CodeQL does not infer the module-level
// `let`'s string initializer as the operand type of `instanceof` (js/implicit-operand-conversion).
function stdoutOf(outcome: ExecOutcome): string | null {
  return outcome instanceof Error ? null : outcome;
}

/**
 * The snapshot now carries Win32_Process.Name, and only agent executables may be
 * killed (safe-kill-targets). Fixtures name every PID the fake tasklist reports as
 * `node.exe`, which is what those tests mean; a row that already has a Name keeps it.
 */
function namedSnapshot(raw: string): string {
  let rows: Record<string, unknown>[] = [];
  try {
    const parsed: unknown = JSON.parse(raw || '[]');
    rows = (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[];
  } catch {
    return raw;
  }
  const seen = new Set(rows.map((r) => r.ProcessId));
  const tasklistStdout = stdoutOf(tasklistOutcome);
  const alive =
    tasklistStdout === null
      ? []
      : [...tasklistStdout.matchAll(/node\.exe\s+(\d+)/g)].map((m) => Number(m[1]));
  for (const pid of alive) {
    if (!seen.has(pid)) rows.push({ ProcessId: pid, ParentProcessId: 0, CommandLine: 'node' });
  }
  return JSON.stringify(rows.map((r) => ({ Name: 'node.exe', ...r })));
}

const execSyncMock = mock((command: string, _opts?: unknown): string => {
  if (command.startsWith('tasklist')) return resolveExecOutcome(tasklistOutcome);
  if (command.startsWith('netstat')) return resolveExecOutcome(netstatOutcome);
  if (command.startsWith('taskkill')) return resolveExecOutcome(taskkillOutcome);
  if (command.startsWith('powershell')) return namedSnapshot(resolveExecOutcome(snapshotOutcome));
  throw new Error(`unexpected exec command in test: ${command}`);
});

mock.module('child_process', () => ({
  ...realChildProcess,
  execSync: execSyncMock,
}));
// Liveness is now checked in-process (utils/common/pid-alive); keep the tasklist script as its source.
mock.module('../../utils/common/pid-alive', () => ({
  isPidAlive: (pid: number) => {
    const stdout = stdoutOf(tasklistOutcome);
    return stdout !== null && stdout.includes(String(pid));
  },
}));

const infoMock = mock((..._args: unknown[]) => {});
const warnMock = mock((..._args: unknown[]) => {});
const errorMock = mock((..._args: unknown[]) => {});
const debugMock = mock((..._args: unknown[]) => {});

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: infoMock, warn: warnMock, error: errorMock, debug: debugMock }),
  logger: { info: infoMock, warn: warnMock, error: errorMock, debug: debugMock },
  getBackendLogFilePath: () => '/fake/backend.log',
}));

const {
  registerProcess,
  unregisterProcess,
  countLiveTrackedProcesses,
  clearAllPidFiles,
  resetBackendProtectedPidsCache,
} = await import('./agent-process-tracker');

const PID_DIR = join(process.cwd(), '.agent-pids');

const originalPlatform = process.platform;

beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});

afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

/** Marks a PID as alive to tasklist and NOT listening on port 3001 — the "normal zombie" shape. */
function makePidAliveNotListening(pid: number): void {
  tasklistOutcome = `Image Name  PID Session Name\nnode.exe    ${pid} Console`;
  netstatOutcome = new Error('findstr: no match (exit 1)');
}

beforeEach(() => {
  existsSyncMock.mockClear();
  mkdirSyncMock.mockClear();
  writeFileSyncMock.mockClear();
  unlinkSyncMock.mockClear();
  readdirSyncMock.mockClear();
  readFileSyncMock.mockClear();
  execSyncMock.mockClear();
  infoMock.mockClear();
  warnMock.mockClear();
  errorMock.mockClear();
  debugMock.mockClear();

  // The ancestry memo lives for the process; each test supplies its own
  // snapshot, so clear it or the first test's answer sticks to all of them.
  resetBackendProtectedPidsCache();

  existsSyncMock.mockImplementation(() => false);
  mkdirSyncMock.mockImplementation(() => undefined);
  writeFileSyncMock.mockImplementation(() => undefined);
  unlinkSyncMock.mockImplementation(() => undefined);
  readdirSyncMock.mockImplementation(() => []);
  readFileSyncMock.mockImplementation(() => '');

  tasklistOutcome = 'INFO: No tasks are running which match the specified criteria.';
  netstatOutcome = new Error('findstr: no match (exit 1)');
  taskkillOutcome = '';
  snapshotOutcome = '[]';
});

describe('stdoutOf / tasklist outcome handling', () => {
  test('an Error outcome yields null, a string (including empty) is returned untouched', () => {
    expect(stdoutOf(new Error('tasklist failed'))).toBeNull();
    expect(stdoutOf('')).toBe('');
    expect(stdoutOf('node.exe 7 Console')).toBe('node.exe 7 Console');
  });

  test.each([
    ['an Error', new Error('tasklist failed (exit 1)')],
    ['an empty string', ''],
  ])('a PID is not counted alive when tasklist yields %s', (_label, outcome) => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['cli-agent-100.pid']);
    readFileSyncMock.mockImplementation(() =>
      JSON.stringify({ pid: 100, role: 'cli-agent', startedAt: 't', parentPid: 1 }),
    );
    tasklistOutcome = outcome;
    expect(countLiveTrackedProcesses('cli-agent')).toBe(0);
  });
});

describe('countLiveTrackedProcesses', () => {
  test('returns 0 when the PID directory does not exist', () => {
    existsSyncMock.mockImplementation(() => false);
    expect(countLiveTrackedProcesses('cli-agent')).toBe(0);
  });

  test('counts live PIDs of the requested role only and removes dead-PID files', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => [
      'cli-agent-100.pid',
      'cli-agent-300.pid',
      'worker-200.pid',
    ]);
    readFileSyncMock.mockImplementation((path: string) =>
      String(path).includes('cli-agent-100')
        ? JSON.stringify({ pid: 100, role: 'cli-agent', startedAt: 't', parentPid: 1 })
        : JSON.stringify({ pid: 300, role: 'cli-agent', startedAt: 't', parentPid: 1 }),
    );
    makePidAliveNotListening(100); // tasklist output names 100 only → 300 reads as dead
    expect(countLiveTrackedProcesses('cli-agent')).toBe(1);
    // The dead 300 file self-heals (removed) so it can never pin the count.
    expect(unlinkSyncMock).toHaveBeenCalledWith(join(PID_DIR, 'cli-agent-300.pid'));
    expect(unlinkSyncMock).toHaveBeenCalledTimes(1);
  });

  test('removes unparsable PID files without counting them', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['cli-agent-400.pid']);
    readFileSyncMock.mockImplementation(() => 'not json at all');
    expect(countLiveTrackedProcesses('cli-agent')).toBe(0);
    expect(unlinkSyncMock).toHaveBeenCalledWith(join(PID_DIR, 'cli-agent-400.pid'));
  });

  test('with maxAgeMs, a live PID older than the ceiling is not counted, keeps its file and is named once', () => {
    const now = Date.parse('2026-12-07T14:00:00Z');
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['cli-agent-100.pid', 'cli-agent-101.pid']);
    readFileSyncMock.mockImplementation((path: string) =>
      String(path).includes('cli-agent-100')
        ? JSON.stringify({
            pid: 100,
            role: 'cli-agent',
            taskId: 1843,
            startedAt: '2026-12-07T13:00:00.000Z',
            parentPid: 1,
          })
        : JSON.stringify({
            pid: 101,
            role: 'cli-agent',
            startedAt: '2026-12-07T13:58:00.000Z',
            parentPid: 1,
          }),
    );
    tasklistOutcome = 'node.exe 100 Console\nnode.exe 101 Console';
    const ceiling = { maxAgeMs: 15 * 60_000, now };
    expect(countLiveTrackedProcesses('cli-agent', ceiling)).toBe(1);
    expect(countLiveTrackedProcesses('cli-agent', ceiling)).toBe(1);
    // The reaper owns the file; the gate only stops waiting on it.
    expect(unlinkSyncMock).not.toHaveBeenCalled();
    const named = warnMock.mock.calls.filter((c) => String(c[1]).includes('older than'));
    expect(named).toHaveLength(1);
    expect(named[0][0]).toMatchObject({ pid: 100, taskId: 1843, ageMinutes: 60 });
  });

  test('without maxAgeMs an old live PID is still counted', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['cli-agent-102.pid']);
    readFileSyncMock.mockImplementation(() =>
      JSON.stringify({
        pid: 102,
        role: 'cli-agent',
        startedAt: '2026-12-01T00:00:00.000Z',
        parentPid: 1,
      }),
    );
    makePidAliveNotListening(102);
    expect(countLiveTrackedProcesses('cli-agent')).toBe(1);
  });

  test('returns 0 (fail-open) and warns when the directory scan fails', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => {
      throw new Error('EACCES');
    });
    expect(countLiveTrackedProcesses('cli-agent')).toBe(0);
    expect(warnMock).toHaveBeenCalledTimes(1);
  });
});

describe('registerProcess', () => {
  test('creates the PID directory when it does not exist yet', () => {
    existsSyncMock.mockImplementation(() => false);
    registerProcess({ pid: 111, role: 'worker', startedAt: 't', parentPid: 1 });
    expect(mkdirSyncMock).toHaveBeenCalledWith(PID_DIR, { recursive: true });
  });

  test('skips directory creation when it already exists', () => {
    existsSyncMock.mockImplementation(() => true);
    registerProcess({ pid: 112, role: 'worker', startedAt: 't', parentPid: 1 });
    expect(mkdirSyncMock).not.toHaveBeenCalled();
  });

  test('writes a JSON PID file named <role>-<pid>.pid', () => {
    existsSyncMock.mockImplementation(() => true);
    const info = {
      pid: 222,
      role: 'cli-agent' as const,
      taskId: 5,
      startedAt: 't0',
      parentPid: 9,
      spawnedAtMs: 1_700_000_000_000,
    };
    registerProcess(info);
    expect(writeFileSyncMock).toHaveBeenCalledWith(
      join(PID_DIR, 'cli-agent-222.pid'),
      JSON.stringify(info, null, 2),
      'utf-8',
    );
    expect(infoMock).toHaveBeenCalledTimes(1);
  });

  // Task 1575 (Q1): the file records the exact identity read at spawn (birth
  // and exe), never a spawn time. A file without one is never used to kill.
  test('records the exact spawn identity, and rewrites the file once the read finishes', async () => {
    existsSyncMock.mockImplementation(() => true);
    const vk = await import('../../../scripts/process-kill/verified-kill.cjs');
    const ready = { pid: 223, exitCode: null, signalCode: null };
    vk.recordSpawnIdentitySync(ready, () => ({
      pid: 223,
      birth: '639000000000000010',
      exe: 'claude.exe',
    }));
    registerProcess({ pid: 223, role: 'worker', startedAt: 't', parentPid: 1 });
    const first = JSON.parse(String(writeFileSyncMock.mock.calls[0][1]));
    expect(first).toMatchObject({ birth: '639000000000000010', exe: 'claude.exe' });
    expect(first.spawnedAtMs).toBeUndefined();

    writeFileSyncMock.mockClear();
    let release: (row: { pid: number; birth: string; exe: string }) => void = () => {};
    const pending = vk.recordSpawnIdentity(
      { pid: 224, exitCode: null, signalCode: null },
      { read: () => new Promise((r) => (release = r)) },
    );
    registerProcess({ pid: 224, role: 'worker', startedAt: 't', parentPid: 1 });
    expect(JSON.parse(String(writeFileSyncMock.mock.calls[0][1])).birth).toBeUndefined();
    release({ pid: 224, birth: '639000000000000020', exe: 'codex.exe' });
    await pending;
    await Promise.resolve();
    const rewritten = JSON.parse(String(writeFileSyncMock.mock.calls[1][1]));
    expect(rewritten).toMatchObject({ pid: 224, birth: '639000000000000020', exe: 'codex.exe' });
  });

  test('a process without a spawn record gets no identity (never killed later)', () => {
    existsSyncMock.mockImplementation(() => true);
    registerProcess({ pid: 225, role: 'worker', startedAt: 't', parentPid: 1 });
    const written = JSON.parse(String(writeFileSyncMock.mock.calls[0][1]));
    expect(written.birth).toBeUndefined();
    expect(written.spawnedAtMs).toBeUndefined();
  });

  test('swallows a write failure and logs it instead of throwing', () => {
    existsSyncMock.mockImplementation(() => true);
    writeFileSyncMock.mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() =>
      registerProcess({ pid: 333, role: 'worker', startedAt: 't', parentPid: 1 }),
    ).not.toThrow();
    expect(errorMock).toHaveBeenCalledTimes(1);
  });
});

describe('unregisterProcess', () => {
  test('no-ops when the PID directory does not exist', () => {
    existsSyncMock.mockImplementation(() => false);
    unregisterProcess(1);
    expect(readdirSyncMock).not.toHaveBeenCalled();
    expect(unlinkSyncMock).not.toHaveBeenCalled();
  });

  test('removes the matching PID file and stops at the first match', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['worker-100.pid', 'cli-agent-200.pid']);
    unregisterProcess(100);
    expect(unlinkSyncMock).toHaveBeenCalledTimes(1);
    expect(unlinkSyncMock).toHaveBeenCalledWith(join(PID_DIR, 'worker-100.pid'));
    expect(infoMock).toHaveBeenCalledTimes(1);
  });

  test('does nothing when no file matches the pid', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['worker-999.pid']);
    unregisterProcess(100);
    expect(unlinkSyncMock).not.toHaveBeenCalled();
  });

  test('swallows errors while scanning and logs them', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => {
      throw new Error('EACCES');
    });
    expect(() => unregisterProcess(100)).not.toThrow();
    expect(errorMock).toHaveBeenCalledTimes(1);
  });
});

// NOTE: cleanupZombieProcesses / killProcessTreeSafely moved to
// agent-process-tracker.kill.test.ts when the kill moved behind the verified
// kill (task 1575); they now need a fake process table, not taskkill strings.

describe('clearAllPidFiles', () => {
  test('no-ops when the PID directory does not exist', () => {
    existsSyncMock.mockImplementation(() => false);
    expect(() => clearAllPidFiles()).not.toThrow();
    expect(readdirSyncMock).not.toHaveBeenCalled();
  });

  test('deletes every .pid file and ignores non-.pid files', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['a.pid', 'b.pid', 'notes.txt']);
    clearAllPidFiles();
    expect(unlinkSyncMock).toHaveBeenCalledTimes(2);
    expect(unlinkSyncMock).toHaveBeenCalledWith(join(PID_DIR, 'a.pid'));
    expect(unlinkSyncMock).toHaveBeenCalledWith(join(PID_DIR, 'b.pid'));
    expect(infoMock).toHaveBeenCalledTimes(1);
  });

  test('does not log a summary when there are no .pid files to clear', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['notes.txt']);
    clearAllPidFiles();
    expect(infoMock).not.toHaveBeenCalled();
  });

  test('continues past an individual unlink failure', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => ['a.pid', 'b.pid']);
    let calls = 0;
    unlinkSyncMock.mockImplementation(() => {
      calls++;
      if (calls === 1) throw new Error('locked');
    });
    expect(() => clearAllPidFiles()).not.toThrow();
    expect(unlinkSyncMock).toHaveBeenCalledTimes(2);
  });

  test('swallows a directory-scan failure via the outer catch', () => {
    existsSyncMock.mockImplementation(() => true);
    readdirSyncMock.mockImplementation(() => {
      throw new Error('EACCES');
    });
    expect(() => clearAllPidFiles()).not.toThrow();
    expect(errorMock).toHaveBeenCalledTimes(1);
  });
});
