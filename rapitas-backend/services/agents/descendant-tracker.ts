/**
 * descendant-tracker
 *
 * Remembers an agent CLI's descendants for the whole run, with their identity
 * (pid, birth, exe, command line), so its teardown can kill what the agent
 * started even after the parent links are gone, and the phase-end residue
 * sweep can find what is left in a worktree. Not responsible for the kill
 * itself (agent-process-tracker's killProcessTreeSafely, process-kill/) or for
 * the backend's own protection.
 *
 * Why a run-long record: capturing only at close misses a process whose
 * intermediate shell already exited. Task 514 (2026-11-20) had a Codex
 * implementer start trendline's dev stack from a bash that exited first; the
 * stack outlived the run, held port 3100 for the next one, and kept the
 * backend's inherited LISTEN handle across a restart — a ghost socket that
 * took the whole app down.
 */
import {
  collectKillTargets,
  listWindowsProcessSnapshot,
  verifiedWalkRoot,
  type ProcessSnapshotEntry,
} from './process-tree-kill';
import type { ProcessIdentity } from './process-kill/verified-kill';
import {
  identityMismatch,
  normExe,
  spawnRecordForPid,
  msToTicks,
} from '../../../scripts/process-kill/verified-kill.cjs';

/** How often the descendants are re-read during a run. */
export const DESCENDANT_SAMPLE_MS = 30_000; // each sample is a full CIM process listing
/** A worktree's record is dropped this long after its last update (task 1575). */
export const WORKTREE_RECORD_TTL_MS = 60 * 60_000;

/** Injectable pieces, so tests need neither a clock nor a real process table. */
export interface DescendantTrackerDeps {
  snapshot?: () => ProcessSnapshotEntry[];
  /** Runs `fn` repeatedly; returns a cancel function. */
  schedule?: (fn: () => void) => () => void;
  /** Worktree the agent runs in; its descendants are kept for the residue sweep. */
  workdir?: string;
  now?: () => number;
  rootIdentity?: ProcessIdentity;
}

/** A running record of one agent's descendants. */
export interface DescendantTracker {
  /** Stop sampling and return the descendants still alive as the same process. */
  stop: () => ProcessIdentity[];
  root: () => ProcessIdentity | null;
}

/** One recorded descendant. */
export interface TrackedProcess {
  pid: number;
  ppid: number;
  birth?: string;
  exe?: string;
  cmd: string;
}

function defaultSchedule(fn: () => void): () => void {
  const timer = setInterval(fn, DESCENDANT_SAMPLE_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/** Latest full snapshot taken by any tracker, for the kill-command audit. */
let lastSnapshot: { takenAt: number; entries: ProcessSnapshotEntry[] } | null = null;

/** Per-worktree record of every descendant seen, for the phase-end residue sweep. */
const worktreeRecords = new Map<string, Map<string, { proc: TrackedProcess; seenAt: number }>>();

function worktreeKey(dir: string): string {
  return dir.replace(/[\\/]+$/, '').toLowerCase();
}

function identityKey(proc: ProcessIdentity): string {
  return JSON.stringify([proc.pid, proc.birth, normExe(proc.exe), proc.cmd]);
}

function pruneRecords(now: number): void {
  for (const [key, records] of worktreeRecords) {
    for (const [id, entry] of records)
      if (now - entry.seenAt > WORKTREE_RECORD_TTL_MS) records.delete(id);
    if (records.size === 0) worktreeRecords.delete(key);
  }
}

function recordForWorktree(workdir: string, proc: TrackedProcess, now: number): void {
  const key = worktreeKey(workdir);
  let rec = worktreeRecords.get(key);
  if (!rec) {
    rec = new Map();
    worktreeRecords.set(key, rec);
  }
  rec.set(identityKey(proc), { proc, seenAt: now });
  pruneRecords(now);
}

function sameProcess(recorded: TrackedProcess, current: ProcessSnapshotEntry | undefined): boolean {
  return (
    !!current &&
    identityMismatch(
      recorded,
      {
        ...current,
        birth: current.birth ?? '',
        exe: current.exe ?? '',
      },
      true,
    ) === null
  );
}

function toIdentity(p: TrackedProcess): ProcessIdentity {
  return { pid: p.pid, birth: p.birth, exe: p.exe, cmd: p.cmd, spec: 'known' };
}

/**
 * Start recording `rootPid`'s descendants.
 *
 * Each sample adds the descendants reachable at that moment, keyed by pid with
 * the identity seen. `stop` takes one last sample and keeps only pids that are
 * still the same process (birth and command line), so a pid Windows handed to
 * an unrelated process since is never returned.
 *
 * @param rootPid - The agent CLI's process id / エージェント CLI の PID
 * @param deps - Injectable snapshot and scheduler / テスト用の注入
 * @returns The tracker / 追跡器
 */
export function trackDescendants(
  rootPid: number,
  deps: DescendantTrackerDeps = {},
): DescendantTracker {
  const isWindows = process.platform === 'win32' || deps.snapshot !== undefined;
  const snapshot = deps.snapshot ?? listWindowsProcessSnapshot;
  const now = deps.now ?? Date.now;
  const seen = new Map<string, TrackedProcess>();
  const spawnRecord = spawnRecordForPid(rootPid);
  let rootIdentity = deps.rootIdentity ?? spawnRecord?.identity ?? null;
  const root = () => rootIdentity;

  const sample = (): ProcessSnapshotEntry[] => {
    if (!isWindows) return [];
    const snap = snapshot();
    const t = now();
    if (snap.length > 0) lastSnapshot = { takenAt: t, entries: snap };
    const byPid = new Map(snap.map((e) => [e.pid, e]));
    const verifiedRoot = verifiedWalkRoot(snap, rootPid, root());
    for (const pid of collectKillTargets(snap, verifiedRoot)) {
      const e = byPid.get(pid);
      if (!e?.birth || !e.exe) continue;
      seen.set(identityKey(e), e);
      if (deps.workdir) recordForWorktree(deps.workdir, e, t);
    }
    return snap;
  };

  let stopped = false;
  if (spawnRecord?.promise && !rootIdentity)
    void spawnRecord.promise.then((identity) => {
      rootIdentity = identity;
      if (!stopped) sample();
    });
  else sample();
  const cancel = (deps.schedule ?? defaultSchedule)(() => {
    sample();
  });

  return {
    root,
    stop: () => {
      stopped = true;
      cancel();
      const current = new Map(sample().map((e) => [e.pid, e]));
      const alive: ProcessIdentity[] = [];
      for (const proc of seen.values()) {
        if (sameProcess(proc, current.get(proc.pid))) alive.push(toIdentity(proc));
      }
      return alive;
    },
  };
}

/** Trackers running per agent pid, started alongside resource sampling. */
const running = new Map<number, DescendantTracker>();
/** Results of stopped trackers, waiting for the teardown's capture. */
const finished = new Map<string, ProcessIdentity[]>();
/** How long a stopped tracker's result waits for its capture before it is dropped. */
const FINISHED_TTL_MS = 10 * 60_000;

/**
 * Start recording an agent CLI's descendants for its whole run.
 *
 * @param pid - Agent CLI process id / エージェント CLI の PID
 * @param deps - Injectable snapshot, scheduler and worktree / テスト用の注入と worktree
 */
export function startTrackingDescendants(pid: number, deps: DescendantTrackerDeps = {}): void {
  if (running.has(pid)) return;
  running.set(pid, trackDescendants(pid, deps));
}

/**
 * Stop recording; the result is kept for {@link captureTrackedDescendants}.
 *
 * @param pid - Agent CLI process id / エージェント CLI の PID
 */
export function stopTrackingDescendants(pid: number): void {
  const tracker = running.get(pid);
  if (!tracker) return;
  running.delete(pid);
  const values = tracker.stop();
  const root = tracker.root();
  if (!root) return;
  const key = identityKey(root);
  finished.set(key, values);
  const drop = setTimeout(() => {
    if (finished.get(key) === values) finished.delete(key);
  }, FINISHED_TTL_MS);
  (drop as { unref?: () => void }).unref?.();
}

/**
 * Descendants to kill at an agent's teardown: those reachable now, plus any
 * recorded during the run that are still the same process.
 *
 * Drop-in for process-tree-kill's captureDescendants, which only sees what is
 * reachable at the moment of the call.
 *
 * @param rootPid - Agent CLI process id / エージェント CLI の PID
 * @param workdir - Optional launch cwd for command-line orphan matching / 起動時cwd
 * @returns Descendant identities / 子孫の身元
 */
export function captureTrackedDescendants(
  rootPid: number,
  workdir?: string,
  rootIdentity?: ProcessIdentity | null,
): ProcessIdentity[] {
  const activeRoot = running.get(rootPid)?.root();
  const key = rootIdentity && rootIdentity.pid === rootPid ? identityKey(rootIdentity) : null;
  if (key && activeRoot && identityKey(activeRoot) === key) stopTrackingDescendants(rootPid);
  const recorded = key ? (finished.get(key) ?? []) : [];
  if (key) finished.delete(key);
  const out = new Map<number, ProcessIdentity>(recorded.map((p) => [p.pid, p]));
  if (process.platform === 'win32') {
    const snap = listWindowsProcessSnapshot();
    if (snap.length > 0) {
      lastSnapshot = { takenAt: Date.now(), entries: snap };
      const byPid = new Map(snap.map((e) => [e.pid, e]));
      for (const pid of collectKillTargets(
        snap,
        verifiedWalkRoot(snap, rootPid, rootIdentity),
        workdir,
      )) {
        const e = byPid.get(pid);
        if (!out.has(pid) && e?.birth && e.exe) out.set(pid, toIdentity(e));
      }
    }
  }
  return [...out.values()];
}

/**
 * The most recent full snapshot, when it is younger than `maxAgeMs`.
 *
 * @param maxAgeMs - Freshness limit / 鮮度の上限
 * @param now - Current time / 現在時刻
 * @returns Snapshot and its time, or null / 一覧と取得時刻
 */
export function getRecentSnapshot(
  maxAgeMs: number,
  now = Date.now(),
): { takenAt: number; entries: ProcessSnapshotEntry[] } | null {
  if (!lastSnapshot || now - lastSnapshot.takenAt > maxAgeMs) return null;
  return lastSnapshot;
}

/**
 * Hand the residue sweep everything recorded for a worktree and forget it.
 *
 * @param workdir - Worktree path / worktree のパス
 * @returns Recorded processes / 記録したプロセス
 */
export function takeWorktreeRecord(
  workdir: string,
  endedAt: number,
  now = Date.now(),
): TrackedProcess[] {
  pruneRecords(now);
  const cutoff = BigInt(msToTicks(endedAt));
  const records = worktreeRecords.get(worktreeKey(workdir));
  return [...(records?.values() ?? [])]
    .map((entry) => entry.proc)
    .filter((p) => !/^\d+$/.test(p.birth ?? '') || BigInt(p.birth!) <= cutoff);
}

export function consumeWorktreeRecords(workdir: string, confirmed: TrackedProcess[]): void {
  const records = worktreeRecords.get(worktreeKey(workdir));
  for (const p of confirmed) {
    const id = identityKey(p);
    if (records?.get(id)?.proc === p) records.delete(id);
  }
}

/** Reset module state between tests. */
export function resetDescendantTrackerState(): void {
  running.clear();
  finished.clear();
  worktreeRecords.clear();
  lastSnapshot = null;
}
