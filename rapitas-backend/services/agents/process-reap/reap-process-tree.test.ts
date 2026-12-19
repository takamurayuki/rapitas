/**
 * reap-process-tree.test
 *
 * The executable-name guard must hold for whichever process table the kill is
 * decided from, including when the first read failed (task 1641). The table is
 * a fixture and the executor only records; the verified-kill decision is real.
 * No real process is touched.
 */
import { describe, test, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import * as realChildProcess from 'child_process';
import * as vkReal from '../../../../scripts/process-kill/verified-kill.cjs';
import { AUX_JOB_LAUNCHER_NAME } from '../../../utils/ai-client/windows-aux-job-binary';

const VK_PATH = '../../../../scripts/process-kill/verified-kill.cjs';
type Row = { pid: number; ppid: number; birth: string; exe: string; cmd: string };

const real = { ...vkReal };
let rows: Row[] = [];
let portOwners: number[] = [];
let reads = 0;
let failingReads: (read: number) => boolean = () => false;
const executed: number[] = [];
const readTable = () => {
  reads += 1;
  if (failingReads(reads)) throw new Error('powershell timeout');
  return { rows, portOwners };
};
mock.module(VK_PATH, () => ({
  ...real,
  readTableSync: readTable,
  verifiedKillSync: (req: Parameters<typeof real.verifiedKillSync>[0], deps = {}) =>
    real.verifiedKillSync(req, {
      readTableSync: readTable,
      // After the default, so the reader the tracker passes in wins.
      ...deps,
      executeSync: (targets) => {
        executed.push(...targets.map((t) => t.pid));
        return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
      },
      audit: () => null,
    }),
}));
mock.module('child_process', () => ({
  ...realChildProcess,
  execSync: (command: string) => {
    if (command.startsWith('netstat')) return '';
    throw new Error(`unexpected exec: ${command}`);
  },
}));
const warns: Array<{ detail: unknown; msg: string }> = [];
const noop = () => {};
mock.module('../../../config/logger', () => ({
  createLogger: () => ({
    info: noop,
    debug: noop,
    error: noop,
    warn: (detail: unknown, msg?: string) => warns.push({ detail, msg: String(msg ?? detail) }),
  }),
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  getBackendLogFilePath: () => '/fake/backend.log',
}));

const { killProcessTreeSafely, resetBackendProtectedPidsCache } =
  await import('../agent-process-tracker');
// The entry itself, not the tracker's re-export.
const reapEntry = await import('./reap-process-tree');

const originalPlatform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

const T0 = Date.now() - 3_600_000;
const birth = (offsetMs: number) => real.msToTicks(T0 + offsetMs);
const row = (pid: number, ppid: number, exe: string, offsetMs = 1000): Row => ({
  pid,
  ppid,
  birth: birth(offsetMs),
  exe,
  cmd: `${exe} x`,
});
const known = (r: Row) => ({ pid: r.pid, birth: r.birth, exe: r.exe });
const remember = (pid: number) =>
  real.recordSpawnIdentitySync({ pid, exitCode: null, signalCode: null }, () => ({
    pid,
    birth: birth(1000),
    exe: 'node.exe',
  }));
const refusedWarnings = () => warns.filter((w) => w.msg.includes('Refusing to kill non-agent'));
const firstReadFails = (read: number) => read === 1;

beforeEach(() => {
  rows = [];
  portOwners = [];
  reads = 0;
  failingReads = () => false;
  executed.length = 0;
  warns.length = 0;
  resetBackendProtectedPidsCache();
});

describe('killProcessTreeSafely: name guard on the table the kill is decided from', () => {
  test('first read fails: known non-agent targets are not killed, agent ones are', () => {
    rows = [row(5101, 1, 'notepad.exe'), row(5102, 1, 'msedge.exe'), row(5103, 1, 'node.exe')];
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5100, { knownTargets: rows.map(known) })).toBe(true);
    expect(executed).toEqual([5103]);
    expect(refusedWarnings()).toHaveLength(1);
    expect(refusedWarnings()[0].detail).toEqual({
      pid: 5100,
      refused: [
        { pid: 5101, name: 'notepad.exe' },
        { pid: 5102, name: 'msedge.exe' },
      ],
    });
  });

  const tree = (root: number) => [
    row(root, 1, 'node.exe'),
    row(root + 1, root, 'notepad.exe', 2000),
    row(root + 2, root, 'bun.exe', 2000),
  ];

  test('first read fails: a non-agent descendant is not added by the tree walk', () => {
    remember(5200);
    rows = tree(5200);
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5200)).toBe(true);
    expect(executed.sort()).toEqual([5200, 5202]);
  });

  test('every read succeeds: a non-agent descendant is still not killed', () => {
    remember(5300);
    rows = tree(5300);
    expect(killProcessTreeSafely(5300)).toBe(true);
    expect(executed.sort()).toEqual([5300, 5302]);
    expect(refusedWarnings()).toHaveLength(1);
  });

  test('a row without an executable name is not killed', () => {
    rows = [row(5351, 1, ''), row(5352, 1, 'node.exe')];
    failingReads = firstReadFails;
    // The recorded identity names an agent; the row's own (empty) name decides.
    const targets = [{ ...known(rows[0]), exe: 'node.exe' }, known(rows[1])];
    expect(killProcessTreeSafely(5350, { knownTargets: targets })).toBe(true);
    expect(executed).toEqual([5352]);
    // Refused by the name guard (spared), not by the identity comparison.
    expect(refusedWarnings().map((w) => w.detail)).toEqual([
      { pid: 5350, refused: [{ pid: 5351, name: '' }] },
    ]);
  });

  test('only the read before the kill fails: nothing is killed', () => {
    remember(5450);
    rows = tree(5450);
    failingReads = (read) => read === 2;
    expect(killProcessTreeSafely(5450, { knownTargets: rows.map(known) })).toBe(false);
    expect(executed).toEqual([]);
  });

  test('the table is readable but empty: nothing is killed', () => {
    remember(5460);
    const gone = tree(5460);
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5460, { knownTargets: gone.map(known) })).toBe(false);
    expect(executed).toEqual([]);
  });

  test('reaping the same tree twice kills it once', () => {
    remember(5470);
    rows = tree(5470);
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5470)).toBe(true);
    rows = rows.filter((r) => !executed.includes(r.pid));
    executed.length = 0;
    expect(killProcessTreeSafely(5470)).toBe(false);
    expect(executed).toEqual([]);
  });

  test('no table is readable: nothing is killed', () => {
    remember(5400);
    rows = tree(5400);
    failingReads = () => true;
    expect(killProcessTreeSafely(5400)).toBe(false);
    expect(executed).toEqual([]);
  });

  test('the re-read fails too: a later successful read is never used unguarded', () => {
    remember(5500);
    rows = tree(5500);
    failingReads = (read) => read <= 2;
    expect(killProcessTreeSafely(5500, { knownTargets: rows.map(known) })).toBe(false);
    expect(executed).toEqual([]);
  });

  test('a lingering auxiliary job launcher is reaped: from reap-process-tree.ts', () => {
    // A look-alike image name stays protected; only the launcher's own name is allowed.
    rows = [row(5801, 1, AUX_JOB_LAUNCHER_NAME), row(5802, 1, `x-${AUX_JOB_LAUNCHER_NAME}`)];
    expect(reapEntry.killProcessTreeSafely(5800, { knownTargets: rows.map(known) })).toBe(true);
    expect(executed).toEqual([5801]);
    expect(refusedWarnings()).toHaveLength(1);
  });

  test('first read fails: the backend port listener stays protected', () => {
    rows = [row(5601, 1, 'node.exe')];
    portOwners = [5601];
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5600, { knownTargets: rows.map(known) })).toBe(false);
    expect(executed).toEqual([]);
  });

  test('first read fails and only non-agent targets: nothing is killed, and it is logged', () => {
    rows = [row(5701, 1, 'notepad.exe')];
    failingReads = firstReadFails;
    expect(killProcessTreeSafely(5700, { knownTargets: rows.map(known) })).toBe(false);
    expect(executed).toEqual([]);
    expect(refusedWarnings()).toHaveLength(1);
  });
});
