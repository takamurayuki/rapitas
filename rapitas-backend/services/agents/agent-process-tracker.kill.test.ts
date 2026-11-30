/**
 * agent-process-tracker.kill.test
 *
 * cleanupZombieProcesses and killProcessTreeSafely after the kill moved behind
 * the shared identity-verified kill (task 1575). The process table is a
 * fixture and the executor only records; the verified-kill decision is real.
 * No real process or file is touched.
 */
import { describe, test, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import * as realFs from 'fs';
import * as realChildProcess from 'child_process';
import * as vkReal from '../../../scripts/process-kill/verified-kill.cjs';

const VK_PATH = '../../../scripts/process-kill/verified-kill.cjs';
type Row = { pid: number; ppid: number; birth: string; exe: string; cmd: string };

const real = { ...vkReal };
let rows: Row[] = [];
let tableFails = false;
let portOwners: number[] = [];
let executeResult: 'killed' | 'refused' = 'killed';
const executed: number[] = [];
const readTable = () => {
  if (tableFails) throw new Error('powershell timeout');
  return { rows, portOwners };
};
mock.module(VK_PATH, () => ({
  ...real,
  readTableSync: readTable,
  verifiedKillSync: (req: Parameters<typeof real.verifiedKillSync>[0], deps = {}) =>
    real.verifiedKillSync(req, {
      ...deps,
      readTableSync: readTable,
      executeSync: (targets) => {
        executed.push(...targets.map((t) => t.pid));
        return targets.map((t) => ({ pid: t.pid, result: executeResult }));
      },
      audit: () => null,
    }),
}));

const files = new Map<string, string>();
let dirExists = true;
let dirThrows = false;
let unlinkThrows = false;
const unlinked: string[] = [];
const base = (p: string) => String(p).split(/[\\/]/).pop() ?? '';
mock.module('fs', () => ({
  ...realFs,
  existsSync: () => {
    if (dirThrows) throw new Error('unexpected fs failure');
    return dirExists;
  },
  mkdirSync: () => undefined,
  writeFileSync: () => undefined,
  unlinkSync: (p: string) => {
    if (unlinkThrows) throw new Error('ENOENT');
    unlinked.push(base(p));
    files.delete(base(p));
  },
  readdirSync: () => [...files.keys()],
  readFileSync: (p: string) => files.get(base(p)) ?? '',
}));
mock.module('child_process', () => ({
  ...realChildProcess,
  execSync: (command: string) => {
    if (command.startsWith('netstat')) return '';
    throw new Error(`unexpected exec: ${command}`);
  },
}));
mock.module('../../utils/common/pid-alive', () => ({
  isPidAlive: (pid: number) => rows.some((r) => r.pid === pid),
}));
const warns: string[] = [];
const errors: unknown[] = [];
const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({
    info: noop,
    debug: noop,
    error: (o: unknown) => errors.push(o),
    warn: (o: unknown, msg?: string) => warns.push(String(msg ?? o)),
  }),
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  getBackendLogFilePath: () => '/fake/backend.log',
}));

const { cleanupZombieProcesses, killProcessTreeSafely, resetBackendProtectedPidsCache } =
  await import('./agent-process-tracker');

const originalPlatform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

const T0 = Date.now() - 3_600_000;
const birth = (offsetMs: number) => real.msToTicks(T0 + offsetMs);
const proc = (pid: number, ppid: number, cmd = 'node x', offsetMs = 1000): Row => ({
  pid,
  ppid,
  birth: birth(offsetMs),
  exe: 'node.exe',
  cmd,
});
// The exact identity a PID file records (birth and exe read at spawn).
const pidFile = (
  name: string,
  pid: number,
  extra: Record<string, unknown> = { birth: birth(1000), exe: 'node.exe' },
) =>
  files.set(name, JSON.stringify({ pid, role: 'worker', startedAt: 't', parentPid: 1, ...extra }));

/** Record a spawn's exact identity, as process-priority.ts does right after spawn. */
const remember = (pid: number, offsetMs = 1000, exe = 'node.exe') =>
  real.recordSpawnIdentitySync({ pid, exitCode: null, signalCode: null }, () => ({
    pid,
    birth: birth(offsetMs),
    exe,
  }));

beforeEach(() => {
  rows = [];
  portOwners = [];
  files.clear();
  unlinked.length = 0;
  executed.length = 0;
  warns.length = 0;
  errors.length = 0;
  dirExists = true;
  dirThrows = false;
  unlinkThrows = false;
  tableFails = false;
  executeResult = 'killed';
  resetBackendProtectedPidsCache();
});

describe('cleanupZombieProcesses', () => {
  test('returns 0 when the PID directory does not exist', () => {
    dirExists = false;
    expect(cleanupZombieProcesses()).toBe(0);
  });

  test('removes an unparsable PID file and continues', () => {
    files.set('broken.pid', 'not json');
    expect(cleanupZombieProcesses()).toBe(0);
    expect(unlinked).toEqual(['broken.pid']);
  });

  test('tolerates unlinkSync itself failing for a corrupt file', () => {
    files.set('broken.pid', 'not json');
    unlinkThrows = true;
    expect(() => cleanupZombieProcesses()).not.toThrow();
  });

  test('removes the PID file for a process that is no longer alive', () => {
    pidFile('worker-500.pid', 500);
    expect(cleanupZombieProcesses()).toBe(0);
    expect(unlinked).toEqual(['worker-500.pid']);
    expect(executed).toEqual([]);
  });

  test('protects the backend itself (never kills it)', () => {
    pidFile('worker-600.pid', 600);
    rows = [proc(process.pid, 600, 'bun server-entry.ts'), proc(600, 0, 'backend-wrapper.ps1', 0)];
    expect(cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
    expect(unlinked).toEqual(['worker-600.pid']);
  });

  test('kills a live zombie whose exact identity still matches and counts it', () => {
    pidFile('cli-agent-700.pid', 700);
    rows = [proc(700, 1)];
    expect(cleanupZombieProcesses()).toBe(1);
    expect(executed).toEqual([700]);
    expect(unlinked).toEqual(['cli-agent-700.pid']);
  });

  test('a spawn-time-only PID file (previous format) is legacy: removed, never killed', () => {
    pidFile('worker-711.pid', 711, { spawnedAtMs: T0 });
    rows = [proc(711, 1)];
    expect(cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
    expect(unlinked).toEqual(['worker-711.pid']);
  });

  test('a legacy PID file without a spawn time is removed but never killed', () => {
    pidFile('worker-710.pid', 710, {});
    rows = [proc(710, 1)];
    expect(cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
    expect(unlinked).toEqual(['worker-710.pid']);
    expect(warns.some((w) => w.includes('Legacy PID file'))).toBe(true);
  });

  test('an exact birth recorded in the file must match', () => {
    pidFile('cli-agent-720.pid', 720, { birth: birth(5), exe: 'node.exe' });
    rows = [proc(720, 1, 'node x', 5_000)];
    expect(cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
  });

  test('still removes the PID file when the kill is refused', () => {
    pidFile('worker-800.pid', 800);
    rows = [proc(800, 1)];
    executeResult = 'refused';
    expect(cleanupZombieProcesses()).toBe(0);
    expect(unlinked).toEqual(['worker-800.pid']);
  });

  test('kills nothing when the process table cannot be read', () => {
    pidFile('worker-810.pid', 810);
    rows = [proc(810, 1)];
    tableFails = true;
    expect(cleanupZombieProcesses()).toBe(0);
    expect(executed).toEqual([]);
  });

  test('processes multiple PID files in one verified kill and sums kills', () => {
    pidFile('worker-900.pid', 900);
    pidFile('cli-agent-901.pid', 901);
    rows = [proc(900, 1), proc(901, 1)];
    expect(cleanupZombieProcesses()).toBe(2);
    expect(executed.sort()).toEqual([900, 901]);
  });

  test('an unexpected top-level failure lands in the outer catch', () => {
    dirThrows = true;
    expect(cleanupZombieProcesses()).toBe(0);
    expect(errors.length).toBe(1);
  });
});

describe('killProcessTreeSafely', () => {
  test('returns false when nothing is alive', () => {
    remember(1000);
    expect(killProcessTreeSafely(1000)).toBe(false);
    expect(executed).toEqual([]);
  });

  test('refuses to kill the backend or its ancestor', () => {
    remember(1001, 0);
    rows = [proc(process.pid, 1001, 'bun server-entry.ts'), proc(1001, 0, 'wrapper', 0)];
    expect(killProcessTreeSafely(1001)).toBe(false);
    expect(executed).toEqual([]);
    expect(warns.some((w) => w.includes('Refusing to kill'))).toBe(true);
  });

  test('a root without a spawn record is not killed, but identified descendants are', () => {
    rows = [proc(1100, 1), proc(1101, 9999, 'bun test')];
    const known = [{ pid: 1101, birth: birth(1000), exe: 'node.exe' }];
    expect(killProcessTreeSafely(1100, { knownTargets: known })).toBe(true);
    expect(executed).toEqual([1101]);
  });

  test('kills a recorded root and its snapshot descendants', () => {
    remember(2000);
    rows = [proc(2000, 1), proc(2001, 2000, 'pnpm dev', 2000)];
    expect(killProcessTreeSafely(2000)).toBe(true);
    expect(executed.sort()).toEqual([2000, 2001]);
  });

  test('sweeps worktree orphans by command line with their snapshot identity', () => {
    remember(2100);
    const wt = 'C:\\Projects\\fusen\\.worktrees\\task-533';
    rows = [proc(2100, 1), proc(2102, 9999, `node ${wt}\\node_modules\\vite\\bin\\vite.js`)];
    expect(killProcessTreeSafely(2100, { workdir: wt })).toBe(true);
    expect(executed.sort()).toEqual([2100, 2102]);
  });

  test('does not sweep by command line for a non-worktree workdir', () => {
    remember(2200);
    rows = [proc(2200, 1), proc(2201, 9999, 'node C:\\Projects\\fusen\\vite.js')];
    expect(killProcessTreeSafely(2200, { workdir: 'C:\\Projects\\fusen' })).toBe(true);
    expect(executed).toEqual([2200]);
  });

  test('drops the backend from the target set but kills the rest', () => {
    remember(2300);
    rows = [
      proc(process.pid, 2301, 'bun server-entry.ts'),
      proc(2301, 0, 'backend-wrapper.ps1', 0),
      proc(2300, 0, 'pnpm dev'),
    ];
    const known = [{ pid: 2301, birth: birth(0), exe: 'node.exe' }];
    expect(killProcessTreeSafely(2300, { knownTargets: known })).toBe(true);
    expect(executed).toEqual([2300]);
  });

  test('returns false when the process table cannot be read', () => {
    remember(2400);
    rows = [proc(2400, 1)];
    tableFails = true;
    expect(killProcessTreeSafely(2400)).toBe(false);
    expect(executed).toEqual([]);
  });
});

describe('killProcessTreeSafely: verifier findings (task 1575)', () => {
  test('R1: the reap keeps the 3001 listener protected (port owners are read)', () => {
    remember(42420);
    portOwners = [42420];
    rows = [proc(42420, 1, 'bun server-entry.ts')];
    expect(killProcessTreeSafely(42420)).toBe(false);
    expect(executed).toEqual([]);
  });

  test('R2: a reused root PID does not lend its identity to the new holder’s children', () => {
    // Root 42430 was a node CLI; it exited and the PID went to explorer an
    // hour later, which then started notepad (42431).
    remember(42430, 1000, 'node.exe');
    rows = [
      { ...proc(42430, 1, 'C:\\Windows\\explorer.exe', 3_000_000), exe: 'explorer.exe' },
      { ...proc(42431, 42430, 'notepad', 3_100_000), exe: 'notepad.exe' },
    ];
    expect(killProcessTreeSafely(42430, { workdir: 'C:\\p\\.worktrees\\task-1' })).toBe(false);
    expect(executed).toEqual([]);
  });

  test('a PID reused 1 s after spawn by another exe is refused (R6)', () => {
    remember(42470, 1000, 'cmd.exe');
    rows = [{ ...proc(42470, 1, 'notepad', 2000), exe: 'notepad.exe' }];
    expect(killProcessTreeSafely(42470)).toBe(false);
    expect(executed).toEqual([]);
  });
});
