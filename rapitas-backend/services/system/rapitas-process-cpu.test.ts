/**
 * rapitas-process-cpu.test
 *
 * Task 1553: the resource gate must judge on the CPU of rapitas's own process
 * tree (backend + agents + verification children, grandchildren included),
 * averaged over a window — never on other applications' load.
 *
 * Task 1682: the snapshot goes through the persistent reader when it is on, and
 * the sampler pid it reports is the reader's (or the one-shot child's).
 */
import { afterEach, beforeEach, describe, test, expect, mock } from 'bun:test';
import * as realChildProcess from 'child_process';
import { EventEmitter } from 'events';
import type { ProcSample } from './rapitas-process-cpu';

type Callback = (err: Error | null, stdout: string, stderr: string) => void;
const execFiles: string[] = [];
const cpuBody = (cpu: number) => `100,4,${cpu}\n200,100,5000`;

/** A fake reader child: answers each request line through `behave`. */
type FakeReader = EventEmitter & { pid: number; kills: number; reply: (o: object) => void };
const readers: FakeReader[] = [];
let behave: ((req: { id: number }, child: FakeReader) => void) | undefined;
const answer = (req: { id: number }, child: FakeReader) =>
  child.reply({ id: req.id, ok: true, body: cpuBody(20_000_000 * (readers.indexOf(child) + 1)) });

function fakeSpawn(): FakeReader {
  const child = Object.assign(new EventEmitter(), {
    pid: 2_000_000_000 + readers.length,
    kills: 0,
  });
  const out = Object.assign(new EventEmitter(), { setEncoding() {}, ref() {}, unref() {} });
  const stdin = Object.assign(new EventEmitter(), {
    ref() {},
    unref() {},
    end() {},
    write(text: string) {
      const msg = JSON.parse(text);
      if ('id' in msg) setImmediate(() => (behave ?? answer)(msg, fake));
      return true;
    },
  });
  const fake = Object.assign(child, {
    stdout: out,
    stdin,
    reply: (o: object) => out.emit('data', JSON.stringify(o) + '\n'),
    ref() {},
    unref() {},
    kill() {
      fake.kills += 1;
    },
  });
  readers.push(fake);
  return fake;
}

mock.module('child_process', () => ({
  ...realChildProcess,
  execFile: (file: string, _args: string[], _opts: unknown, cb: Callback) => {
    execFiles.push(file);
    setImmediate(() => cb(null, cpuBody(5_000_000), ''));
    return { pid: 7000 + execFiles.length };
  },
  spawn: () => fakeSpawn(),
}));

const {
  parseCimOutput,
  parsePsOutput,
  parsePsTime,
  collectTree,
  computeIntervalCpuMs,
  windowAveragePercent,
  readProcessSnapshot,
} = await import('./rapitas-process-cpu');
const reader = await import('../../../scripts/process-kill/table/persistent-reader.cjs');

describe('readProcessSnapshot through the persistent reader', () => {
  beforeEach(() => {
    execFiles.length = 0;
    readers.length = 0;
    behave = undefined;
    reader.resetPersistentReader();
    reader.setPersistentReaderEnabled(true);
  });
  afterEach(() => reader.resetPersistentReader());

  test('is off by default under bun test (NODE_ENV=test)', () => {
    reader.setPersistentReaderEnabled(null);
    reader.enableByDefault();
    expect(reader.isPersistentReaderEnabled()).toBe(false);
  });

  test('10 reads start one reader; the sampler pid is the reader; disabled, 10 one-shot reads', async () => {
    for (let i = 0; i < 10; i++) {
      const snap = await readProcessSnapshot();
      expect(snap.rows[0]).toEqual({ pid: 100, ppid: 4, cpuMs: 2000 });
      expect(snap.samplerPid).toBe(readers[0]!.pid);
    }
    expect(readers.length).toBe(1);
    expect(execFiles.length).toBe(0);
    reader.setPersistentReaderEnabled(false);
    for (let i = 0; i < 10; i++) await readProcessSnapshot();
    expect(execFiles.length).toBe(10);
    expect(readers.length).toBe(1);
  });

  test('a dead reader costs one one-shot read (its pid is the sampler) and is replaced', async () => {
    behave = (_req, child) => child.emit('exit', 1, null);
    const snap = await readProcessSnapshot();
    expect(snap.rows[0]!.cpuMs).toBe(500);
    expect(snap.samplerPid).toBe(7001);
    expect(execFiles.length).toBe(1);
    behave = undefined;
    const next = await readProcessSnapshot();
    expect(next.rows[0]!.cpuMs).toBe(4000);
    expect(next.samplerPid).toBe(readers[1]!.pid);
    expect(execFiles.length).toBe(1);
  });

  test('a silent reader times out: one one-shot read, a kill, and a new reader next time', async () => {
    // NOTE: timeoutsToKill 1 keeps this the stuck-reader case (slow readers are kept;
    // persistent-reader.test.cjs pins those).
    // startupGraceMs and holdMs 0: kill at once and replace on the next read.
    reader.configurePersistentReader({
      maxReaderWaitMs: 50,
      timeoutsToKill: 1,
      startupGraceMs: 0,
      holdMs: 0,
    });
    behave = () => {};
    expect((await readProcessSnapshot()).rows[0]!.cpuMs).toBe(500);
    expect(execFiles.length).toBe(1);
    expect(readers[0]!.kills).toBe(1);
    behave = undefined;
    expect((await readProcessSnapshot()).rows[0]!.cpuMs).toBe(4000);
    expect(readers.length).toBe(2);
  });
});

describe('parsers', () => {
  test('parseCimOutput reads pid,ppid,100ns-ticks lines into ms', () => {
    const out = 'header noise\r\n100,4,20000000\r\n200,100,5000\r\n\r\nbad,line\r\n';
    expect(parseCimOutput(out)).toEqual([
      { pid: 100, ppid: 4, cpuMs: 2000 },
      { pid: 200, ppid: 100, cpuMs: 0.5 },
    ]);
  });

  test('parsePsTime handles mm:ss, hh:mm:ss and dd-hh:mm:ss', () => {
    expect(parsePsTime('00:05')).toBe(5_000);
    expect(parsePsTime('01:02:03')).toBe((3600 + 120 + 3) * 1000);
    expect(parsePsTime('2-00:00:01')).toBe((2 * 86400 + 1) * 1000);
    expect(parsePsTime('1:05.50')).toBe(65_500);
    expect(parsePsTime('garbage')).toBeNull();
  });

  test('parsePsOutput reads pid ppid time', () => {
    expect(parsePsOutput('  10     1 00:00:02\n  11    10 00:01:00\nxx\n')).toEqual([
      { pid: 10, ppid: 1, cpuMs: 2000 },
      { pid: 11, ppid: 10, cpuMs: 60_000 },
    ]);
  });
});

describe('collectTree', () => {
  const snap: ProcSample[] = [
    { pid: 1, ppid: 0, cpuMs: 999 }, // system
    { pid: 100, ppid: 1, cpuMs: 10 }, // backend (root)
    { pid: 110, ppid: 100, cpuMs: 20 }, // cmd.exe (verify shell)
    { pid: 111, ppid: 110, cpuMs: 30 }, // tsc (grandchild)
    { pid: 120, ppid: 100, cpuMs: 5 }, // sampler powershell
    { pid: 500, ppid: 1, cpuMs: 99_999 }, // msedgewebview2 (other app)
  ];

  test('keeps the root and every descendant, grandchildren included', () => {
    const pids = collectTree(snap, 100, new Set())
      .map((s) => s.pid)
      .sort();
    expect(pids).toEqual([100, 110, 111, 120]);
  });

  test("excludes the sampler's own process", () => {
    const pids = collectTree(snap, 100, new Set([120])).map((s) => s.pid);
    expect(pids).not.toContain(120);
  });

  test('another application outside the tree is never included', () => {
    expect(collectTree(snap, 100, new Set()).map((s) => s.pid)).not.toContain(500);
  });

  test('survives a ppid cycle (pid reuse) without looping', () => {
    const cyc: ProcSample[] = [
      { pid: 100, ppid: 200, cpuMs: 1 },
      { pid: 200, ppid: 100, cpuMs: 1 },
    ];
    expect(collectTree(cyc, 100, new Set()).length).toBe(2);
  });

  test('a missing root yields an empty tree', () => {
    expect(collectTree(snap, 4242, new Set())).toEqual([]);
  });
});

describe('computeIntervalCpuMs', () => {
  test('sums per-pid deltas; a new pid adds its whole value; exited pids add nothing', () => {
    const prev: ProcSample[] = [
      { pid: 100, ppid: 1, cpuMs: 1000 },
      { pid: 110, ppid: 100, cpuMs: 500 },
    ];
    const cur: ProcSample[] = [
      { pid: 100, ppid: 1, cpuMs: 1600 },
      { pid: 111, ppid: 100, cpuMs: 300 },
    ];
    expect(computeIntervalCpuMs(prev, cur)).toBe(600 + 300);
  });

  test('a counter that went backwards (pid reuse) counts as new, never negative', () => {
    expect(
      computeIntervalCpuMs([{ pid: 7, ppid: 1, cpuMs: 900 }], [{ pid: 7, ppid: 1, cpuMs: 100 }]),
    ).toBe(100);
  });
});

describe('windowAveragePercent', () => {
  const now = 1_000_000;
  test('averages only the intervals inside the window, as % of host capacity', () => {
    const intervals = [
      { at: now - 400_000, cpuMs: 120_000, elapsedMs: 30_000 }, // outside a 5-min window
      { at: now - 60_000, cpuMs: 30_000, elapsedMs: 30_000 },
      { at: now, cpuMs: 30_000, elapsedMs: 30_000 },
    ];
    // 60 s CPU over 60 s × 4 cores = 25%
    expect(windowAveragePercent(intervals, 300_000, 4, now)).toBe(25);
  });

  test('null without any interval in the window', () => {
    expect(windowAveragePercent([], 300_000, 4, now)).toBeNull();
    expect(
      windowAveragePercent([{ at: now - 999_999, cpuMs: 1, elapsedMs: 1 }], 300_000, 4, now),
    ).toBeNull();
  });

  test('clamps to [0, 100]', () => {
    expect(windowAveragePercent([{ at: now, cpuMs: 1e9, elapsedMs: 1 }], 300_000, 4, now)).toBe(
      100,
    );
  });
});
