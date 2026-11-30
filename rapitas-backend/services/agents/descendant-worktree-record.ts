/**
 * descendant-worktree-record
 *
 * Per-worktree record of every agent descendant the tracker saw, kept for the
 * phase-end residue sweep (task 1575). Not responsible for sampling the
 * process table (descendant-tracker) or for killing (process-kill/).
 *
 * Split out of descendant-tracker.ts (task 1578) to keep that file under 300
 * lines; descendant-tracker re-exports the public functions.
 */
import type { ProcessIdentity } from './process-kill/verified-kill';
import { normExe, msToTicks } from '../../../scripts/process-kill/verified-kill.cjs';

/** A worktree's record is dropped this long after its last update (task 1575). */
export const WORKTREE_RECORD_TTL_MS = 60 * 60_000;

/** One recorded descendant. */
export interface TrackedProcess {
  pid: number;
  ppid: number;
  birth?: string;
  exe?: string;
  cmd: string;
}

const worktreeRecords = new Map<string, Map<string, { proc: TrackedProcess; seenAt: number }>>();

/**
 * Normalised map key for a worktree path.
 *
 * @param dir - Worktree path / worktree のパス
 * @returns Key without trailing separators, lower-cased / 正規化したキー
 */
export function worktreeKey(dir: string): string {
  return dir.replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * Key that tells two processes apart even when the pid was reused.
 *
 * @param proc - Process identity / プロセスの身元
 * @returns Key / キー
 */
export function identityKey(proc: ProcessIdentity): string {
  return JSON.stringify([proc.pid, proc.birth, normExe(proc.exe), proc.cmd]);
}

/**
 * Drop records not updated within the TTL.
 *
 * @param now - Current time (ms) / 現在時刻
 */
export function pruneRecords(now: number): void {
  for (const [key, records] of worktreeRecords) {
    for (const [id, entry] of records)
      if (now - entry.seenAt > WORKTREE_RECORD_TTL_MS) records.delete(id);
    if (records.size === 0) worktreeRecords.delete(key);
  }
}

/**
 * Remember a descendant seen in a worktree.
 *
 * @param workdir - Worktree path / worktree のパス
 * @param proc - The descendant / 子孫
 * @param now - Time it was seen (ms) / 観測時刻
 */
export function recordForWorktree(workdir: string, proc: TrackedProcess, now: number): void {
  const key = worktreeKey(workdir);
  let rec = worktreeRecords.get(key);
  if (!rec) {
    rec = new Map();
    worktreeRecords.set(key, rec);
  }
  rec.set(identityKey(proc), { proc, seenAt: now });
  pruneRecords(now);
}

/**
 * Hand the residue sweep everything recorded for a worktree and forget it.
 *
 * @param workdir - Worktree path / worktree のパス
 * @param endedAt - When the phase ended; later-born processes are excluded / フェーズ終了時刻
 * @param now - Current time / 現在時刻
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

/**
 * Forget the records the sweep has dealt with.
 *
 * @param workdir - Worktree path / worktree のパス
 * @param confirmed - Records returned by takeWorktreeRecord / 処理済みの記録
 */
export function consumeWorktreeRecords(workdir: string, confirmed: TrackedProcess[]): void {
  const records = worktreeRecords.get(worktreeKey(workdir));
  for (const p of confirmed) {
    const id = identityKey(p);
    if (records?.get(id)?.proc === p) records.delete(id);
  }
}

/** Reset the records between tests. */
export function resetWorktreeRecords(): void {
  worktreeRecords.clear();
}
