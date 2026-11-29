/**
 * descendant-tracker.test
 *
 * Task 514 (2026-11-20): a Codex implementer started trendline's dev stack
 * (`node scripts/dev-all.mjs` → server.exe, worker.exe, next dev) from a bash
 * that exited soon after. When the agent closed, the descendant capture saw
 * no link to the stack, so it outlived the run, held port 3100 for the next
 * one and the backend's own LISTEN handle across a restart — a ghost socket
 * that took the whole app down.
 */
import { describe, expect, test } from 'bun:test';
import { recordSpawnIdentity } from '../../../scripts/process-kill/verified-kill.cjs';
import { trackDescendants } from './descendant-tracker';
import type { ProcessSnapshotEntry } from './process-tree-kill';

const ROOT = 100;
const proc = (pid: number, ppid: number, cmd: string): ProcessSnapshotEntry => ({
  pid,
  ppid,
  cmd,
  birth: '1000',
  exe: 'bun.exe',
});

/** A clock-free tracker: samples are taken when the test calls `tick`. */
function harness(snapshots: ProcessSnapshotEntry[][]) {
  let i = 0;
  let tick: () => void = () => {};
  const tracker = trackDescendants(ROOT, {
    snapshot: () => snapshots[Math.min(i, snapshots.length - 1)],
    rootIdentity: snapshots[0][0],
    schedule: (fn) => {
      tick = fn;
      return () => {};
    },
  });
  return {
    tracker,
    next: () => {
      i += 1;
      tick();
    },
  };
}

describe('trackDescendants', () => {
  test('取得待ちの起動記録を使い、再利用された起点とその子を追跡しない', async () => {
    const pid = 42534;
    const original = { ...proc(pid, 1, 'codex exec'), birth: '1000', exe: 'codex.exe' };
    const child = { pid, exitCode: null, signalCode: null };
    let finishRead!: (identity: typeof original) => void;
    const ready = recordSpawnIdentity(child, {
      read: () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    });
    const known = { ...proc(42535, pid, 'bun test'), birth: '1010' };
    let snapshot = [original, known];
    const tracker = trackDescendants(pid, { snapshot: () => snapshot, schedule: () => () => {} });
    expect(tracker.root()).toBeNull();

    finishRead(original);
    await ready;
    expect(tracker.root()).toEqual({ pid, birth: original.birth, exe: original.exe });

    const reused = { ...original, birth: '2000' };
    const unrelated = { ...proc(42536, pid, 'bun test'), birth: '2010' };
    snapshot = [reused, known, unrelated];
    expect(tracker.stop().map(({ pid: trackedPid }) => trackedPid)).toEqual([known.pid]);
  });

  test('keeps a process whose intermediate shell exited before the agent closed', () => {
    const { tracker, next } = harness([
      // mid-run: agent → bash → node dev-all → server.exe
      [
        proc(ROOT, 1, 'codex exec'),
        proc(200, ROOT, 'bash -c start.sh'),
        proc(300, 200, 'node scripts/dev-all.mjs 3100'),
        proc(301, 300, 'C:\wt\server.exe'),
      ],
      // at close: bash is gone, the stack lives on with a dead parent
      [
        proc(ROOT, 1, 'codex exec'),
        proc(300, 200, 'node scripts/dev-all.mjs 3100'),
        proc(301, 300, 'C:\wt\server.exe'),
      ],
    ]);
    next();
    expect(
      tracker
        .stop()
        .map((p) => p.pid)
        .sort(),
    ).toEqual([300, 301]);
  });

  test('drops a tracked pid that now belongs to a different command (PID reuse)', () => {
    const { tracker, next } = harness([
      [proc(ROOT, 1, 'codex exec'), proc(300, ROOT, 'node scripts/dev-all.mjs 3100')],
      [proc(ROOT, 1, 'codex exec'), proc(300, 4, 'C:\Windows\explorer.exe')],
    ]);
    next();
    expect(tracker.stop()).toEqual([]);
  });

  test('stops sampling once stopped', () => {
    let cancelled = false;
    const tracker = trackDescendants(ROOT, {
      snapshot: () => [proc(ROOT, 1, 'codex exec')],
      schedule: () => () => {
        cancelled = true;
      },
    });
    tracker.stop();
    expect(cancelled).toBe(true);
  });
});

describe('captureTrackedDescendants', () => {
  test('returns what the run recorded, even when the teardown capture cannot reach it', async () => {
    const { startTrackingDescendants, stopTrackingDescendants, captureTrackedDescendants } =
      await import('./descendant-tracker');
    const PID = 987_654; // no such process: the fresh capture finds nothing
    let tick: () => void = () => {};
    let phase = 0;
    const identity = proc(PID, 1, 'codex exec');
    startTrackingDescendants(PID, {
      rootIdentity: identity,
      snapshot: () =>
        phase === 0
          ? [identity, proc(5000, PID, 'node scripts/dev-all.mjs 3100')]
          : [proc(5000, 4242, 'node scripts/dev-all.mjs 3100')],
      schedule: (fn) => {
        tick = fn;
        return () => {};
      },
    });
    tick();
    phase = 1;
    stopTrackingDescendants(PID);
    expect(captureTrackedDescendants(PID, undefined, identity).map((p) => p.pid)).toContain(5000);
  });
});

describe('identity and the worktree record (task 1575)', () => {
  const B1 = '639000000000100000';
  const B2 = '639000000000900000';
  const WT = (n: number) => `C:/r/.worktrees/task-${n}`;
  const withBirth = (
    pid: number,
    ppid: number,
    cmd: string,
    birth: string,
  ): ProcessSnapshotEntry => ({
    pid,
    ppid,
    cmd,
    birth,
    exe: 'bun.exe',
  });

  test('a pid with the same command but a different birth is dropped', () => {
    const { tracker, next } = harness([
      [withBirth(ROOT, 1, 'codex exec', B1), withBirth(300, ROOT, 'bun test', B1)],
      [withBirth(ROOT, 1, 'codex exec', B1), withBirth(300, 1, 'bun test', B2)],
    ]);
    next();
    expect(tracker.stop()).toEqual([]);
  });

  test('stop returns birth and exe so the kill can be verified', () => {
    const { tracker } = harness([
      [withBirth(ROOT, 1, 'codex exec', B1), withBirth(300, ROOT, 'bun test', B1)],
    ]);
    expect(tracker.stop()).toEqual([
      { pid: 300, birth: B1, exe: 'bun.exe', cmd: 'bun test', spec: 'known' },
    ]);
  });

  test('descendants are kept per worktree until the sweep takes them, and expire after 60 min', async () => {
    const mod = await import('./descendant-tracker');
    mod.resetDescendantTrackerState();
    let now = Date.parse('2026-11-28T00:00:00Z');
    const start = (n: number, pid: number) =>
      mod.trackDescendants(ROOT, {
        snapshot: () => [withBirth(ROOT, 1, 'codex', B1), withBirth(pid, ROOT, 'bun test', B1)],
        rootIdentity: withBirth(ROOT, 1, 'codex', B1),
        schedule: () => () => {},
        workdir: WT(n),
        now: () => now,
      });
    start(1, 300).stop();
    expect(mod.getRecentSnapshot(30_000, now)?.entries.length).toBe(2);
    const records = mod.takeWorktreeRecord(`${WT(1)}/`, now, now);
    expect(records.map((p) => p.pid)).toEqual([300]);
    mod.consumeWorktreeRecords(WT(1), records);
    expect(mod.takeWorktreeRecord(WT(1), now, now)).toEqual([]);

    start(2, 301);
    now += mod.WORKTREE_RECORD_TTL_MS + 1;
    start(3, 302);
    expect(mod.takeWorktreeRecord(WT(2), now, now)).toEqual([]);
    expect(mod.takeWorktreeRecord(WT(3), now, now).map((p) => p.pid)).toEqual([302]);
    expect(mod.getRecentSnapshot(30_000, now + 60_000)).toBeNull();
  });
});
