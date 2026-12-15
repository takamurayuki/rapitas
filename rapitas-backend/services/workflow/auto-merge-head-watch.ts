/**
 * auto-merge-head-watch
 *
 * Remembers, per task, which PR head SHA the watcher last saw while a CI wait ran
 * past its window, and when it saw that SHA change. It does not read GitHub and
 * does not decide anything — auto-merge-pending-probe turns the result into a verdict.
 *
 * NOTE: In-process only. A restart forgets every record; the next read then counts as
 * a first sighting, and the decision falls back to the commit date, which can only
 * make a CI timeout come sooner, never later.
 */

/** Most tasks remembered at once; the oldest is dropped past this. */
export const HEAD_WATCH_MAX = 200;

interface HeadRecord {
  sha: string;
  /** Epoch ms the current SHA was first seen replacing another one; null when never seen changing. */
  changedAt: number | null;
}

const records = new Map<number, HeadRecord>();

/**
 * Record the head SHA seen on this pass.
 *
 * @param taskId - Task id. / タスクID
 * @param sha - Current head SHA, or null when unreadable. / 現在の先頭SHA
 * @param now - Epoch ms of this pass. / 今回の時刻
 * @returns When the head was seen changing to this SHA, or null if it was not seen changing
 *   (first sighting, unchanged since first sighting, or SHA unreadable). / 変化を観測した時刻
 */
export function observeHead(taskId: number, sha: string | null, now: number): number | null {
  if (!sha) return null;
  const prev = records.get(taskId);
  if (!prev) {
    remember(taskId, { sha, changedAt: null });
    return null;
  }
  if (prev.sha === sha) return prev.changedAt;
  remember(taskId, { sha, changedAt: now });
  return now;
}

/**
 * Drop a task's record once its wait is over.
 *
 * @param taskId - Task id. / タスクID
 */
export function forgetHead(taskId: number): void {
  records.delete(taskId);
}

/** Clear everything (tests). */
export function resetHeadWatchForTests(): void {
  records.clear();
}

function remember(taskId: number, rec: HeadRecord): void {
  records.delete(taskId); // re-insert so Map order tracks recency
  records.set(taskId, rec);
  if (records.size > HEAD_WATCH_MAX) {
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }
}
