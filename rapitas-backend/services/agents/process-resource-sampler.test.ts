/**
 * process-resource-sampler ユニットテスト
 *
 * `/proc` パース関数の境界値と、Windows で共有一覧（process-snapshot の
 * 購読）から CPU とメモリを出すライフサイクルを検証する。
 *
 * NOTE: Windows の経路は task 1578 で `tasklist /v` の起動をやめ、共有一覧の
 * KernelModeTime・UserModeTime・WorkingSetSize から値を出すようになった。
 * 下の start/stop の describe は process.platform を 'win32' に固定し、
 * 共有一覧の読み取りを configureSnapshotFeed で注入する（Linux CI でも同じ経路を
 * 通すため。task #869 と同じ理由）。exec が呼ばれないことは execCalls で数える。
 */
import { describe, test, expect, mock, beforeAll, afterAll, afterEach } from 'bun:test';
import * as realChildProcess from 'child_process';
import type { ResourceSnapshotEntry } from './process-snapshot';

// 他の export は実体を透過する。exec は呼ばれた回数だけ数え、spawnSync は
// 追跡器の停止時の同期取得を本物の PowerShell にしないために失敗させる。
let execCalls = 0;
mock.module('child_process', () => ({
  ...realChildProcess,
  exec: (...args: unknown[]) => {
    execCalls += 1;
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb(new Error('exec must not be used'), '', '');
  },
  spawnSync: () => ({ error: new Error('mocked'), status: null, stdout: '', stderr: '' }),
}));

const {
  parseProcStatCpuTimeMs,
  parseProcStatusRssKb,
  startResourceSampling,
  stopResourceSampling,
} = await import('./process-resource-sampler');
const { configureSnapshotFeed, flushSnapshotFeed, resetSnapshotFeed } =
  await import('./process-snapshot');

describe('parseProcStatCpuTimeMs()', () => {
  test('正常系: utime+stime を USER_HZ=100 前提で ms に変換する', () => {
    // fields: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime ...
    const line = '123 (node) S 1 1 1 0 -1 0 0 0 0 0 250 150 0 0';
    expect(parseProcStatCpuTimeMs(line)).toBe((250 + 150) * 10);
  });

  test('プロセス名に空白や括弧を含む場合でも最後の ) を起点に正しく解析する', () => {
    const line = '123 (my weird ) process) S 1 1 1 0 -1 0 0 0 0 0 40 10 0 0';
    expect(parseProcStatCpuTimeMs(line)).toBe((40 + 10) * 10);
  });

  test('フィールド不足など不正な形式は null を返す', () => {
    expect(parseProcStatCpuTimeMs('malformed line without parens')).toBeNull();
    expect(parseProcStatCpuTimeMs('123 (node) S 1')).toBeNull();
  });
});

describe('parseProcStatusRssKb()', () => {
  test('正常系: VmRSS 行を KB として抽出する', () => {
    const content = 'Name:\tnode\nVmRSS:\t   102400 kB\nVmSize:\t  200000 kB\n';
    expect(parseProcStatusRssKb(content)).toBe(102400);
  });

  test('VmRSS 行が無い場合は null を返す', () => {
    expect(parseProcStatusRssKb('Name:\tnode\n')).toBeNull();
  });
});

/** 共有一覧の読み取りを注入する。周期は手動で進める。 */
function feed(rowsFor: () => ResourceSnapshotEntry[]) {
  let tick: () => void = () => {};
  let reads = 0;
  configureSnapshotFeed({
    read: async () => (reads++, rowsFor()),
    schedule: (fn) => {
      tick = fn;
      return () => {};
    },
  });
  return { tick: () => tick(), reads: () => reads };
}

const row = (pid: number, birth: string, cpuTimeMs: number, workingSetKb: number) => ({
  pid,
  ppid: 1,
  cmd: 'claude',
  birth,
  exe: 'claude.exe',
  cpuTimeMs,
  workingSetKb,
});

describe('start/stopResourceSampling() — Windows は共有一覧から出す (task 1578)', () => {
  const originalPlatform = process.platform;

  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  afterEach(() => {
    resetSnapshotFeed();
    execCalls = 0;
  });

  test('tasklist を起動せずに CPU とメモリを取得し、peakRssKb は最大値を保つ', async () => {
    const pid = 55555;
    let rows = [row(pid, '100', 120_000, 51_200)];
    const f = feed(() => rows);
    startResourceSampling(pid);
    await flushSnapshotFeed();
    rows = [row(pid, '100', 125_000, 40_000)];
    f.tick();
    await flushSnapshotFeed();
    expect(stopResourceSampling(pid)).toEqual({ cpuTimeMs: 125_000, peakRssKb: 51_200 });
    expect(execCalls).toBe(0);
    // 追跡器と計測器の2つが購読しても、初回の読み取りは1回だけ
    expect(f.reads()).toBe(2);
  });

  test('同じ PID でも birth が違う行（PID の再利用）は無視する', async () => {
    const pid = 55556;
    let rows = [row(pid, '100', 1_000, 2_000)];
    const f = feed(() => rows);
    startResourceSampling(pid);
    await flushSnapshotFeed();
    rows = [row(pid, '999', 900_000, 900_000)];
    f.tick();
    await flushSnapshotFeed();
    expect(stopResourceSampling(pid)).toEqual({ cpuTimeMs: 1_000, peakRssKb: 2_000 });
  });

  test('起点が一覧にない・列が無い・読み取りが失敗した場合は値を更新しない', async () => {
    const pid = 55557;
    let mode = 'ok';
    const f = feed(() => {
      if (mode === 'fail') throw new Error('powershell timed out');
      if (mode === 'gone') return [row(1, '1', 5, 5)];
      if (mode === 'nocols') return [{ pid, ppid: 1, cmd: 'claude', birth: '100', exe: 'c.exe' }];
      return [row(pid, '100', 3_000, 4_000)];
    });
    startResourceSampling(pid);
    await flushSnapshotFeed();
    for (const m of ['fail', 'gone', 'nocols']) {
      mode = m;
      f.tick();
      await flushSnapshotFeed();
    }
    expect(stopResourceSampling(pid)).toEqual({ cpuTimeMs: 3_000, peakRssKb: 4_000 });
  });

  test('停止後に届いた一覧は戻り値にも次の計測にも影響しない', async () => {
    const pid = 55558;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    configureSnapshotFeed({
      read: async () => {
        await gate;
        return [row(pid, '100', 7_000, 8_000)];
      },
      schedule: () => () => {},
    });
    startResourceSampling(pid);
    expect(stopResourceSampling(pid)).toEqual({ cpuTimeMs: null, peakRssKb: null });
    release();
    await flushSnapshotFeed();
    expect(stopResourceSampling(pid)).toEqual({ cpuTimeMs: null, peakRssKb: null });
  });

  test('一度も値が取れなかった PID は stop で null/null を返す', async () => {
    feed(() => {
      throw new Error('process not found');
    });
    startResourceSampling(999999);
    await flushSnapshotFeed();
    expect(stopResourceSampling(999999)).toEqual({ cpuTimeMs: null, peakRssKb: null });
  });

  test('未登録の PID を stop しても例外を投げず null/null を返す', () => {
    expect(stopResourceSampling(888888)).toEqual({ cpuTimeMs: null, peakRssKb: null });
  });

  test('start を同じ PID で2回呼んでも二重登録しない(冪等)', async () => {
    const f = feed(() => []);
    startResourceSampling(777777);
    startResourceSampling(777777);
    await flushSnapshotFeed();
    expect(f.reads()).toBe(1);
    stopResourceSampling(777777);
    expect(stopResourceSampling(777777)).toEqual({ cpuTimeMs: null, peakRssKb: null });
  });
});
