/**
 * agent-process-tracker.pid-reuse.test
 *
 * Task 1575 (2026-11-27): explorer.exe was killed with its whole tree, the
 * shape of `taskkill /F /T /PID <n>` against a PID that had been handed to it
 * after the recorded agent process exited. These tests give the tracker a PID
 * file / spawn record for an old process while the same PID now belongs to
 * explorer.exe, and assert that nothing is killed. Before the fix the tracker
 * killed it (execSync taskkill), so these tests fail on the base commit.
 *
 * No real process is touched: fs, child_process, liveness and the shared
 * verified-kill module are mocked; the verified-kill decision itself is real.
 */
import { describe, test, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as realFs from 'fs';
import * as realChildProcess from 'child_process';

const VK_PATH = '../../../scripts/process-kill/verified-kill.cjs';

type Row = { pid: number; ppid: number; birth: string; exe: string; cmd: string };
type VkModule = {
  verifiedKillSync?: (req: unknown, deps?: Record<string, unknown>) => unknown;
  msToTicks?: (ms: number) => string;
  [k: string]: unknown;
};

// The shared module does not exist on the base commit; the tests must still
// load there to show the old behaviour (red-state check).
let realVk: VkModule = {};
try {
  realVk = { ...((await import(VK_PATH)) as VkModule) };
} catch {
  realVk = {};
}
const realVerifiedKillSync = realVk.verifiedKillSync;
const ticks = (ms: number): string =>
  realVk.msToTicks ? realVk.msToTicks(ms) : String(BigInt(ms) * 10000n + 621355968000000000n);

let rows: Row[] = [];
const executed: number[] = [];
const fakeDeps = {
  readTableSync: () => ({ rows, portOwners: [] }),
  executeSync: (targets: Array<{ pid: number }>) => {
    executed.push(...targets.map((t) => t.pid));
    return targets.map((t) => ({ pid: t.pid, result: 'killed' }));
  },
  audit: () => null,
};
mock.module(VK_PATH, () => ({
  ...realVk,
  readTableSync: () => ({ rows, portOwners: [] }),
  verifiedKillSync: (req: unknown, deps: Record<string, unknown> = {}) =>
    realVerifiedKillSync
      ? realVerifiedKillSync(req, { ...deps, ...fakeDeps })
      : { killed: [], targets: [] },
}));

const files = new Map<string, string>();
mock.module('fs', () => ({
  ...realFs,
  existsSync: () => true,
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  unlinkSync: (p: string) => {
    files.delete(String(p).split(/[\\/]/).pop() ?? '');
  },
  readdirSync: () => [...files.keys()],
  readFileSync: (p: string) => files.get(String(p).split(/[\\/]/).pop() ?? '') ?? '',
}));

const taskkills: string[] = [];
mock.module('child_process', () => ({
  ...realChildProcess,
  execSync: (command: string) => {
    if (command.startsWith('taskkill')) {
      taskkills.push(command);
      return '';
    }
    if (command.startsWith('netstat')) return '';
    // Base commit's PowerShell snapshot: the same table in CIM's shape.
    if (command.startsWith('powershell'))
      return JSON.stringify(
        rows.map((r) => ({ ProcessId: r.pid, ParentProcessId: r.ppid, CommandLine: r.cmd })),
      );
    throw new Error(`unexpected exec: ${command}`);
  },
}));
mock.module('../../utils/common/pid-alive', () => ({
  isPidAlive: (pid: number) => rows.some((r) => r.pid === pid),
}));
const warnings: string[] = [];
const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: noop,
    debug: noop,
    error: noop,
    warn: (_o: unknown, msg?: string) => warnings.push(String(msg ?? _o)),
  }),
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  getBackendLogFilePath: () => '/fake/backend.log',
}));

const tracker = await import('./agent-process-tracker');
const recordSync = (await import(VK_PATH)).recordSpawnIdentitySync as
  | ((child: object, read: () => Row | null) => unknown)
  | undefined;
/** Record a spawn's exact identity, as process-priority.ts does right after spawn. */
const remember = (pid: number, bornMs: number, exe: string) =>
  recordSync?.({ pid, exitCode: null, signalCode: null }, () => ({
    pid,
    ppid: 1,
    birth: ticks(bornMs),
    exe,
    cmd: '',
  }));

const originalPlatform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

const NOW = Date.now();
const TWO_HOURS_AGO = NOW - 2 * 3_600_000;
const explorer = (pid: number): Row => ({
  pid,
  ppid: 4,
  birth: ticks(NOW - 10 * 60_000),
  exe: 'explorer.exe',
  cmd: 'C:\\Windows\\Explorer.EXE',
});

beforeEach(() => {
  rows = [];
  files.clear();
  executed.length = 0;
  taskkills.length = 0;
  warnings.length = 0;
  tracker.resetBackendProtectedPidsCache();
});

describe('PID reuse (task 1575)', () => {
  test('a PID file whose PID now belongs to explorer.exe is not killed', () => {
    files.set(
      'cli-agent-4242.pid',
      JSON.stringify({
        pid: 4242,
        role: 'cli-agent',
        startedAt: new Date(TWO_HOURS_AGO).toISOString(),
        parentPid: 1,
        birth: ticks(TWO_HOURS_AGO + 800),
        exe: 'claude.exe',
      }),
    );
    rows = [explorer(4242)];
    expect(tracker.cleanupZombieProcesses()).toBe(0);
    expect(taskkills).toEqual([]);
    expect(executed).toEqual([]);
    expect(files.size).toBe(0);
  });

  test('the same PID file is killed while the PID is still the recorded process', () => {
    files.set(
      'cli-agent-4242.pid',
      JSON.stringify({
        pid: 4242,
        role: 'cli-agent',
        startedAt: new Date(TWO_HOURS_AGO).toISOString(),
        parentPid: 1,
        birth: ticks(TWO_HOURS_AGO + 800),
        exe: 'claude.exe',
      }),
    );
    rows = [
      {
        pid: 4242,
        ppid: 1,
        birth: ticks(TWO_HOURS_AGO + 800),
        exe: 'claude.exe',
        cmd: 'claude --print',
      },
    ];
    expect(tracker.cleanupZombieProcesses()).toBe(1);
    expect(executed).toEqual([4242]);
  });

  test('旧 PID ファイルと同名でも、500 ms 後に起動したプロセスを停止しない', () => {
    const pid = 42533;
    files.set(
      `cli-agent-${pid}.pid`,
      JSON.stringify({
        pid,
        role: 'cli-agent',
        startedAt: new Date(TWO_HOURS_AGO).toISOString(),
        parentPid: 1,
        birth: ticks(TWO_HOURS_AGO),
        exe: 'claude.exe',
      }),
    );
    rows = [{ pid, ppid: 1, birth: ticks(TWO_HOURS_AGO + 500), exe: 'claude.exe', cmd: 'claude' }];

    expect(tracker.cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
    expect(warnings.some((msg) => msg.includes('refused to kill'))).toBe(true);
  });

  test('a spawn record whose PID now belongs to explorer.exe is not reaped', () => {
    remember(5000, TWO_HOURS_AGO + 500, 'cmd.exe');
    rows = [explorer(5000)];
    expect(tracker.killProcessTreeSafely(5000)).toBe(false);
    expect(taskkills).toEqual([]);
    expect(executed).toEqual([]);
  });

  test('a live recorded root is reaped with its descendants', () => {
    remember(5100, TWO_HOURS_AGO + 500, 'cmd.exe');
    rows = [
      { pid: 5100, ppid: 1, birth: ticks(TWO_HOURS_AGO + 500), exe: 'cmd.exe', cmd: 'cmd /c x' },
      { pid: 5101, ppid: 5100, birth: ticks(TWO_HOURS_AGO + 900), exe: 'bun.exe', cmd: 'bun test' },
    ];
    expect(tracker.killProcessTreeSafely(5100)).toBe(true);
    expect(executed.sort()).toEqual([5100, 5101]);
  });

  test('an exited root keeps its recorded child and cannot adopt the reused PID tree', async () => {
    const { startTrackingDescendants } = await import('./descendant-tracker');
    const root = { ...explorer(42530), exe: 'cmd.exe', cmd: 'cmd /c agent' };
    const child = Object.assign(new EventEmitter(), { pid: root.pid, exitCode: null });
    const known = { ...explorer(42531), ppid: root.pid, exe: 'bun.exe', cmd: 'bun test' };
    rows = [root, known];
    recordSync?.(child, () => root);
    startTrackingDescendants(root.pid, {
      subscribe: (fn) => {
        fn(rows);
        return () => {};
      },
    });

    child.emit('exit', 0);
    const reused = { ...explorer(root.pid), birth: ticks(NOW - 100), exe: 'notepad.exe' };
    const unrelated = { ...explorer(42532), ppid: reused.pid, birth: ticks(NOW), exe: 'node.exe' };
    rows = [reused, known, unrelated];
    recordSync?.({ pid: reused.pid, exitCode: null }, () => reused);

    const getSpawnIdentity = realVk.getSpawnIdentity as (child: object) => { identity: Row };
    const rootIdentity = getSpawnIdentity(child).identity;
    const knownTargets = tracker.captureDescendants(root.pid, undefined, rootIdentity);
    expect(knownTargets.map(({ pid }) => pid)).toEqual([known.pid]);
    expect(tracker.killProcessTreeSafely(root.pid, { rootIdentity, knownTargets })).toBe(true);
    expect(executed).toEqual([known.pid]);
    expect(warnings.some((msg) => msg.includes('root not verified'))).toBe(true);
  });
});
