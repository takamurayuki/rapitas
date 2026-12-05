/**
 * agent-process-tracker.boot-cutoff.test
 *
 * The startup cleanup must never kill (or stop tracking) a process started
 * after this backend booted (task 1760). The process table is a fixture and
 * the executor only records; the verified-kill decision is real. No real
 * process or file is touched.
 */
import { describe, test, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import * as realFs from 'fs';
import * as realChildProcess from 'child_process';
import * as vkReal from '../../../scripts/process-kill/verified-kill.cjs';

const VK_PATH = '../../../scripts/process-kill/verified-kill.cjs';
type Row = { pid: number; ppid: number; birth: string; exe: string; cmd: string };

const real = { ...vkReal };
let rows: Row[] = [];
const requested: number[] = [];
const executed: number[] = [];
const readTable = () => ({ rows, portOwners: [] });
mock.module(VK_PATH, () => ({
  ...real,
  readTableSync: readTable,
  verifiedKillSync: (req: Parameters<typeof real.verifiedKillSync>[0], deps = {}) => {
    requested.push(...req.targets.map((t) => t.pid));
    return real.verifiedKillSync(req, {
      ...deps,
      readTableSync: readTable,
      executeSync: (targets) => {
        executed.push(...targets.map((t) => t.pid));
        return targets.map((t) => ({ pid: t.pid, result: 'killed' as const }));
      },
      audit: () => null,
    });
  },
}));

const files = new Map<string, string>();
const base = (p: string) => String(p).split(/[\\/]/).pop() ?? '';
mock.module('fs', () => ({
  ...realFs,
  existsSync: (p: string) => base(p) === '.agent-pids' || files.has(base(p)),
  mkdirSync: () => undefined,
  writeFileSync: (p: string, data: string) => void files.set(base(p), data),
  unlinkSync: (p: string) => void files.delete(base(p)),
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
const noop = () => {};
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: noop, debug: noop, error: noop, warn: noop }),
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  getBackendLogFilePath: () => '/fake/backend.log',
}));

const { cleanupZombieProcesses, registerProcess, resetBackendProtectedPidsCache } =
  await import('./agent-process-tracker');

const originalPlatform = process.platform;
beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

beforeEach(() => {
  rows = [];
  files.clear();
  requested.length = 0;
  executed.length = 0;
  resetBackendProtectedPidsCache();
});

const HOUR_MS = 3_600_000;
/** Born an hour before this test process: a leftover of a previous backend. */
const beforeBoot = (offsetMs = 0) => real.msToTicks(Date.now() - HOUR_MS + offsetMs);
/** Born now, i.e. after the backend (this test process) booted. */
const afterBoot = () => real.msToTicks(Date.now());
const isoBeforeBoot = () => new Date(Date.now() - HOUR_MS).toISOString();
const isoAfterBoot = () => new Date().toISOString();

const row = (pid: number, birth: string, ppid = 1, exe = 'node.exe'): Row => ({
  pid,
  ppid,
  birth,
  exe,
  cmd: `${exe} x`,
});
const writeFile = (pid: number, extra: Record<string, unknown>) =>
  files.set(
    `cli-agent-${pid}.pid`,
    JSON.stringify({
      pid,
      role: 'cli-agent',
      startedAt: isoBeforeBoot(),
      parentPid: 1,
      ...extra,
    }),
  );

type Setup = { pid: number; info: Record<string, unknown>; rows: Row[] };
type Case = { id: string; name: string; setup: () => Setup; killed: number[]; kept: boolean };

/** A file recording `birth`/`node.exe` and a live row carrying the same identity. */
const matching = (pid: number, birth: string, info: Record<string, unknown> = {}): Setup => ({
  pid,
  info: { birth, exe: 'node.exe', ...info },
  rows: [row(pid, birth)],
});
const unidentified = (pid: number, startedAt: string): Setup => ({
  pid,
  info: { startedAt },
  rows: [row(pid, afterBoot())],
});

const CASES: Case[] = [
  {
    id: 'C1',
    name: 'born before boot with a matching identity is killed',
    setup: () => matching(5001, beforeBoot()),
    killed: [5001],
    kept: false,
  },
  {
    id: 'C2',
    name: 'born after boot with a matching identity is left alone',
    // startedAt is old on purpose: an identity is judged by its birth only.
    setup: () => matching(5002, afterBoot()),
    killed: [],
    kept: true,
  },
  {
    id: 'C3',
    name: 'no identity yet, started after boot, is left alone',
    setup: () => unidentified(5003, isoAfterBoot()),
    killed: [],
    kept: true,
  },
  {
    id: 'C4',
    name: 'no identity and an unreadable start time is not killed',
    setup: () => unidentified(5004, 'not a date'),
    killed: [],
    kept: false,
  },
  {
    id: 'C5',
    name: 'no identity, started before boot, is not killed',
    setup: () => unidentified(5005, isoBeforeBoot()),
    killed: [],
    kept: false,
  },
  {
    id: 'C6',
    name: 'an unreadable birth in the process table is not killed',
    setup: () => ({ ...matching(5006, beforeBoot()), rows: [row(5006, '')] }),
    killed: [],
    kept: false,
  },
  {
    id: 'C7',
    name: 'a mismatching birth is not killed',
    setup: () => ({ ...matching(5007, beforeBoot()), rows: [row(5007, beforeBoot(60_000))] }),
    killed: [],
    kept: false,
  },
  {
    id: 'C8',
    name: 'a mismatching exe is not killed',
    setup: () => {
      const birth = beforeBoot();
      return { ...matching(5008, birth), rows: [row(5008, birth, 1, 'notepad.exe')] };
    },
    killed: [],
    kept: false,
  },
  {
    id: 'C9-self',
    name: 'the backend itself is never killed',
    setup: () => {
      const birth = beforeBoot();
      return { ...matching(process.pid, birth), rows: [row(process.pid, birth)] };
    },
    killed: [],
    kept: false,
  },
  {
    id: 'C9-ancestor',
    name: 'an ancestor of the backend is never killed',
    setup: () => {
      const birth = beforeBoot();
      return {
        ...matching(5009, birth),
        rows: [row(5009, birth, 0), row(process.pid, afterBoot(), 5009, 'bun.exe')],
      };
    },
    killed: [],
    kept: false,
  },
  // NOTE: Operator decision (task 1760, design:d2 = A): only the root's birth is
  // judged. A leftover's child is part of the previous run whenever it was born.
  {
    id: 'C10',
    name: 'a leftover root takes its child born after boot with it',
    setup: () => {
      const setup = matching(5010, beforeBoot());
      return { ...setup, rows: [...setup.rows, row(5011, afterBoot(), 5010)] };
    },
    killed: [5010, 5011],
    kept: false,
  },
];

describe('cleanupZombieProcesses: only processes older than this backend are targets', () => {
  test.each(CASES)('$id $name', ({ setup, killed, kept }) => {
    const { pid, info, rows: table } = setup();
    writeFile(pid, info);
    rows = table;

    cleanupZombieProcesses();

    expect([...executed].sort()).toEqual(killed);
    expect(files.has(`cli-agent-${pid}.pid`)).toBe(kept);
  });
});

describe('an agent started while warm-up is still running (task 1760)', () => {
  const child = (pid: number) => ({ pid, exitCode: null, signalCode: null });

  test('S1: the later cleanup kills the leftover only, never the new agent', () => {
    const leftover = beforeBoot();
    writeFile(6001, { birth: leftover, exe: 'node.exe' });
    const rootBirth = afterBoot();
    real.recordSpawnIdentitySync(child(29624), () => ({ birth: rootBirth, exe: 'bun.exe' }));
    registerProcess({
      pid: 29624,
      role: 'cli-agent',
      startedAt: isoAfterBoot(),
      parentPid: process.pid,
    });
    rows = [
      row(6001, leftover),
      row(29624, rootBirth, process.pid, 'bun.exe'),
      row(22712, afterBoot(), 29624, 'claude.exe'),
    ];

    expect(cleanupZombieProcesses()).toBe(1);
    // A second cleanup must not take the surviving file as a leftover either.
    expect(cleanupZombieProcesses()).toBe(0);

    expect(requested).toEqual([6001]);
    expect(executed).toEqual([6001]);
    expect([...files.keys()]).toEqual(['cli-agent-29624.pid']);
  });

  test('S2: a file whose identity read is still pending survives and gets its identity', async () => {
    const birth = afterBoot();
    let finish: (value: { birth: string; exe: string }) => void = noop;
    const pending = real.recordSpawnIdentity(child(6100), {
      read: () => new Promise((resolve) => (finish = resolve)),
    });
    registerProcess({
      pid: 6100,
      role: 'cli-agent',
      startedAt: isoAfterBoot(),
      parentPid: process.pid,
    });
    rows = [row(6100, birth, process.pid, 'bun.exe')];

    cleanupZombieProcesses();
    expect(files.has('cli-agent-6100.pid')).toBe(true);
    finish({ birth, exe: 'bun.exe' });
    await pending;
    await Promise.resolve();

    expect(requested).toEqual([]);
    expect(executed).toEqual([]);
    expect(JSON.parse(files.get('cli-agent-6100.pid') ?? '{}')).toMatchObject({
      birth,
      exe: 'bun.exe',
    });
  });
});
