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

/**
 * A clock-free tracker on a fake shared feed: the first snapshot is delivered
 * on subscribe (the feed's immediate first read), later ones when the test
 * calls `next`. `snapshot` is only the synchronous read `stop` takes.
 */
function harness(snapshots: ProcessSnapshotEntry[][]) {
  let i = 0;
  let push: (snap: ProcessSnapshotEntry[]) => void = () => {};
  const tracker = trackDescendants(ROOT, {
    snapshot: () => snapshots[Math.min(i, snapshots.length - 1)],
    rootIdentity: snapshots[0][0],
    subscribe: (fn) => {
      push = fn;
      fn(snapshots[0]);
      return () => {};
    },
  });
  return {
    tracker,
    next: () => {
      i += 1;
      push(snapshots[Math.min(i, snapshots.length - 1)]);
    },
    push: (snap: ProcessSnapshotEntry[]) => push(snap),
  };
}

/** Delivers `snap()` once on subscribe, like the feed's first read. */
const deliverOnce =
  (snap: () => ProcessSnapshotEntry[]) => (fn: (s: ProcessSnapshotEntry[]) => void) => {
    fn(snap());
    return () => {};
  };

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
    // The first shared read arrives before the spawn identity is known: it is
    // held, not dropped, and taken in once the identity resolves.
    const tracker = trackDescendants(pid, {
      snapshot: () => snapshot,
      subscribe: deliverOnce(() => snapshot),
    });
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
      subscribe: () => () => {
        cancelled = true;
      },
    });
    tracker.stop();
    expect(cancelled).toBe(true);
  });

  test('a snapshot delivered after stop changes nothing (task 1578)', async () => {
    const mod = await import('./descendant-tracker');
    mod.resetDescendantTrackerState();
    const wt = 'C:/r/.worktrees/task-1578-late';
    let push: (s: ProcessSnapshotEntry[]) => void = () => {};
    const tracker = mod.trackDescendants(ROOT, {
      snapshot: () => [proc(ROOT, 1, 'codex exec')],
      rootIdentity: proc(ROOT, 1, 'codex exec'),
      workdir: wt,
      subscribe: (fn) => {
        push = fn;
        return () => {};
      },
    });
    expect(tracker.stop()).toEqual([]);
    push([proc(ROOT, 1, 'codex exec'), proc(300, ROOT, 'bun test')]);
    expect(mod.takeWorktreeRecord(wt, Date.now())).toEqual([]);
  });

  test('a read held for a pending identity is dropped when the tracker stops first', async () => {
    const mod = await import('./descendant-tracker');
    mod.resetDescendantTrackerState();
    const pid = 42600;
    const wt = 'C:/r/.worktrees/task-1578-pending';
    const original = { ...proc(pid, 1, 'codex exec'), exe: 'codex.exe' };
    let finishRead!: (identity: typeof original) => void;
    const ready = recordSpawnIdentity(
      { pid, exitCode: null, signalCode: null },
      { read: () => new Promise((resolve) => (finishRead = resolve)) },
    );
    const tracker = mod.trackDescendants(pid, {
      snapshot: () => [],
      workdir: wt,
      subscribe: deliverOnce(() => [original, proc(42601, pid, 'bun test')]),
    });
    tracker.stop();
    finishRead(original);
    await ready;
    await Promise.resolve();
    expect(mod.takeWorktreeRecord(wt, Date.now())).toEqual([]);
  });

  test('does not take a synchronous snapshot when it starts — the shared feed delivers', () => {
    let syncReads = 0;
    const tracker = trackDescendants(ROOT, {
      snapshot: () => (syncReads++, [proc(ROOT, 1, 'codex exec')]),
      rootIdentity: proc(ROOT, 1, 'codex exec'),
      subscribe: () => () => {},
    });
    expect(syncReads).toBe(0);
    tracker.stop(); // the teardown read stays synchronous (D1)
    expect(syncReads).toBe(1);
  });
});

describe('captureTrackedDescendants', () => {
  test('returns what the run recorded, even when the teardown capture cannot reach it', async () => {
    const { startTrackingDescendants, stopTrackingDescendants, captureTrackedDescendants } =
      await import('./descendant-tracker');
    const PID = 987_654; // no such process: the fresh capture finds nothing
    let push: (s: ProcessSnapshotEntry[]) => void = () => {};
    let phase = 0;
    const identity = proc(PID, 1, 'codex exec');
    const snapshot = () =>
      phase === 0
        ? [identity, proc(5000, PID, 'node scripts/dev-all.mjs 3100')]
        : [proc(5000, 4242, 'node scripts/dev-all.mjs 3100')];
    startTrackingDescendants(PID, {
      rootIdentity: identity,
      snapshot,
      subscribe: (fn) => {
        push = fn;
        return () => {};
      },
    });
    push(snapshot());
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
    const start = (n: number, pid: number) => {
      const snapshot = () => [
        withBirth(ROOT, 1, 'codex', B1),
        withBirth(pid, ROOT, 'bun test', B1),
      ];
      return mod.trackDescendants(ROOT, {
        snapshot,
        rootIdentity: withBirth(ROOT, 1, 'codex', B1),
        subscribe: deliverOnce(snapshot),
        workdir: WT(n),
        now: () => now,
      });
    };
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
