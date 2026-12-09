/**
 * candidate-memo
 *
 * Remembers that the watcher already evaluated a PR and chose to wait, so the next
 * ticks can skip every gh / ratchet call until something observable changes.
 * It only ever remembers "did nothing": merging and completing are always decided
 * from freshly read values, so a stale memo delays work but never causes a merge.
 */

/** Re-read the PR snapshot (one gh call) once the memo is this old. */
export const RECHECK_MS = 3 * 60_000;
/** Force a full evaluation this often, for local changes that leave no GitHub trace. */
export const FULL_REEVALUATE_MS = 30 * 60_000;

/** hold = evaluated and waiting; error = a read failed. */
export type MemoKind = 'hold' | 'error';

interface MemoEntry {
  kind: MemoKind;
  /** GitHub-side fingerprint taken BEFORE the evaluation (hold only). */
  fingerprint: string | null;
  /** Local conditions (mode, threshold, blocking set, latest transition). */
  local: string;
  checkedAt: number;
  evaluatedAt: number;
}

/** What to do with a candidate this tick. */
export type MemoAction = 'skip' | 'evaluate' | 'probe';

const entries = new Map<string, MemoEntry>();

/** Memo key: one entry per task, PR and repository (a PR number is only unique inside its repo). */
export function memoKey(c: {
  taskId: number;
  prNumber: number;
  integrationId: number;
  repository: string;
}): string {
  return `${c.integrationId}:${c.repository}:${c.taskId}:${c.prNumber}`;
}

/**
 * Decide from the memo alone (no I/O).
 *
 * @param key - Memo key. / 鍵
 * @param local - Current local conditions. / 現在のローカル条件
 * @param now - Epoch ms. / 現在時刻
 * @returns skip: do nothing; probe: read a snapshot and compare; evaluate: full evaluation.
 */
export function decideFromMemo(key: string, local: string, now: number): MemoAction {
  const e = entries.get(key);
  if (!e || e.local !== local) return 'evaluate';
  if (now < e.checkedAt || now < e.evaluatedAt) return 'evaluate';
  if (now - e.evaluatedAt >= FULL_REEVALUATE_MS) return 'evaluate';
  if (now - e.checkedAt < RECHECK_MS) return 'skip';
  // An error is never trusted past the recheck window, even when nothing changed.
  return e.kind === 'error' ? 'evaluate' : 'probe';
}

/**
 * Whether the snapshot taken now equals the one the remembered hold was evaluated on.
 *
 * @param key - Memo key. / 鍵
 * @param fingerprint - Fingerprint just read. / 今読んだ指紋
 * @returns True when nothing changed. / 変化なしなら true
 */
export function matchesHold(key: string, fingerprint: string): boolean {
  const e = entries.get(key);
  return !!e && e.kind === 'hold' && e.fingerprint === fingerprint;
}

/**
 * Whether this PR was evaluated or re-read recently enough that the watcher itself will not call
 * gh for it yet. Lets the outage gate skip its own routine probe in the same window (one gh read
 * per PR per RECHECK_MS instead of two sources). Matches on task and PR number because the outage
 * gate does not know the integration or repository.
 *
 * @param taskId - Task id. / タスクID
 * @param prNumber - PR number. / PR番号
 * @param now - Epoch ms. / 現在時刻
 * @returns True while a remembered hold or error is inside its recheck window. / 再照会窓の中なら true
 */
export function isMemoFresh(taskId: number, prNumber: number, now: number): boolean {
  const suffix = `:${taskId}:${prNumber}`;
  for (const [k, e] of entries) {
    if (k.endsWith(suffix) && now >= e.checkedAt && now - e.checkedAt < RECHECK_MS) return true;
  }
  return false;
}

/** Record that a probe found nothing new. */
export function touchChecked(key: string, now: number): void {
  const e = entries.get(key);
  if (e) e.checkedAt = now;
}

/**
 * Remember an evaluation that ended in waiting or in a read error.
 *
 * @param key - Memo key. / 鍵
 * @param kind - hold or error. / 種別
 * @param fingerprint - Snapshot taken before the evaluation. / 評価前の指紋
 * @param local - Local conditions at evaluation time. / ローカル条件
 * @param now - Epoch ms. / 現在時刻
 */
export function rememberEvaluation(
  key: string,
  kind: MemoKind,
  fingerprint: string | null,
  local: string,
  now: number,
): void {
  entries.set(key, { kind, fingerprint, local, checkedAt: now, evaluatedAt: now });
}

/** Forget one candidate (merged, closed, blocked, or no longer a candidate). */
export function forgetCandidate(key: string): void {
  entries.delete(key);
}

/** Drop memo entries of candidates that left the list. */
export function pruneMemo(liveKeys: Set<string>): void {
  for (const k of entries.keys()) if (!liveKeys.has(k)) entries.delete(k);
}

/** Test helper. */
export function resetCandidateMemo(): void {
  entries.clear();
}
