/**
 * run-candidate
 *
 * Runs one candidate through the evaluation, but skips it while nothing observable
 * changed since the last "waiting" verdict, and takes a PR that GitHub reports merged
 * or closed out of the list on the first sighting.
 * NOT responsible for the evaluation itself (process-candidate.ts).
 */
import { prisma } from '../../../config/database';
import { PENDING_TIMEOUT_MS } from '../auto-merge-pending-timeout';
import type { Candidate } from '../auto-merge-candidates';
import { AUTO_MERGE_HELD_CAUSE } from '../record-only-causes';
import {
  decideFromMemo,
  forgetCandidate,
  matchesHold,
  memoKey,
  rememberEvaluation,
  touchChecked,
} from './candidate-memo';
import { readPrSnapshot, type PrSnapshot } from './pr-snapshot';
import { invalidateOriginFetch } from '../../scheduling/origin-fetch/origin-fetch-owner';
import { notifyAutoRunWake } from '../auto-run/wake/auto-run-wake';
import type { Verdict } from './process-candidate';

/** Injectable collaborators (tests). */
export interface RunCandidateDeps {
  /** Evaluate the candidate. */
  process: (c: Candidate, blocking: Set<string>) => Promise<Verdict>;
  /** One gh call returning the PR's fingerprint, or null. */
  readSnapshot: (cwd: string, prNumber: number, repository: string) => Promise<PrSnapshot | null>;
  /** Take a merged/closed PR off the candidate list. */
  settle: (c: Candidate, state: 'merged' | 'closed', baseRef?: string) => Promise<boolean>;
  /** Local conditions that leave no GitHub trace; null = unknown (never memoize). */
  localKey: (c: Candidate, blocking: Set<string>) => Promise<string | null>;
  now: () => number;
  /**
   * Task 1939: a remembered hold whose PR is now DIRTY goes to the conflict path every probe,
   * not only on a full evaluation. Optional so existing callers keep their behaviour.
   */
  onDirtyHold?: (c: Candidate) => Promise<void>;
}

/**

 * Default local key: mode, threshold, base, blocking set and the task's latest transition id,
 * so an approval or policy change re-evaluates even though GitHub looks the same.
 */
export async function readLocalKey(c: Candidate, blocking: Set<string>): Promise<string | null> {
  try {
    const t = await prisma.workflowTransition.findFirst({
      // The watcher's own hold records must not look like a local change, or every hold would defeat its memo.
      where: { taskId: c.taskId, NOT: { cause: AUTO_MERGE_HELD_CAUSE } },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    return [c.mode, c.threshold, c.baseBranch, [...blocking].sort().join(','), t?.id ?? 0].join(
      '|',
    );
  } catch {
    return null;
  }
}

/** Past the CI timeout the evaluation must run so the timeout is reported on time. */
function timeoutDue(c: Candidate, now: number): boolean {
  const since = (c.waitSince ?? c.completedAt)?.getTime();
  return since !== undefined && now - since > PENDING_TIMEOUT_MS;
}

/**
 * Process one candidate, reusing the previous waiting verdict while it is still valid.
 *
 * @param c - The candidate. / 候補
 * @param blocking - Blocking check names. / ブロッキングチェック名
 * @param deps - Collaborators. / 依存
 */
export async function runCandidate(
  c: Candidate,
  blocking: Set<string>,
  deps: Partial<RunCandidateDeps> & Pick<RunCandidateDeps, 'process' | 'settle'>,
): Promise<void> {
  const d: RunCandidateDeps = {
    readSnapshot: readPrSnapshot,
    localKey: readLocalKey,
    now: Date.now,
    ...deps,
  };
  const key = memoKey(c);
  const now = d.now();
  const local = await d.localKey(c, blocking);
  const action =
    local === null || timeoutDue(c, now) ? 'evaluate' : decideFromMemo(key, local, now);
  if (action === 'skip') return;

  let snapshot: PrSnapshot | null = null;
  if (action === 'probe') {
    snapshot = await d.readSnapshot(c.cwd, c.prNumber, c.repository);
    if (snapshot && (snapshot.state === 'merged' || snapshot.state === 'closed')) {
      if (await d.settle(c, snapshot.state, snapshot.baseRef)) forgetCandidate(key);
      return;
    }
    if (snapshot && matchesHold(key, snapshot.fingerprint)) {
      touchChecked(key, now);
      // The hold record is written once, but a conflict must be judged on every probe.
      if (snapshot.mergeState === 'DIRTY' && c.mode === 'merge' && d.onDirtyHold)
        await d.onDirtyHold(c);
      return;
    }
  } else if (local !== null) {
    // Fingerprint BEFORE evaluating: a CI change landing mid-evaluation must mismatch next time.
    snapshot = await d.readSnapshot(c.cwd, c.prNumber, c.repository);
    if (snapshot && (snapshot.state === 'merged' || snapshot.state === 'closed')) {
      if (await d.settle(c, snapshot.state, snapshot.baseRef)) forgetCandidate(key);
      return;
    }
  }

  const verdict = await d.process(c, blocking);
  if (verdict === 'clear') {
    forgetCandidate(key); // finished without a merge (timeout, blocked, head changed): nothing landed
    return;
  }
  if (verdict === 'merged') {
    forgetCandidate(key);
    invalidateOriginFetch();
    notifyAutoRunWake('merge_completed'); // a landed merge may unblock the next task
    return;
  }
  if (verdict === 'error') {
    // A failed read may be a merged/closed PR whose merge ref is gone: ask GitHub right away.
    // Repo-scoped snapshot, so a same-numbered PR in another repo cannot settle this one.
    const after = await d.readSnapshot(c.cwd, c.prNumber, c.repository);
    const state = after?.state;
    if (state === 'merged' || state === 'closed') {
      if (await d.settle(c, state, after?.baseRef)) {
        forgetCandidate(key);
        return;
      }
    }
    if (local !== null) rememberEvaluation(key, 'error', null, local, d.now());
    return;
  }
  // hold: remembered only with a fingerprint — without one we cannot tell when it changes.
  if (local !== null && snapshot)
    rememberEvaluation(key, 'hold', snapshot.fingerprint, local, d.now());
  else forgetCandidate(key);
}
