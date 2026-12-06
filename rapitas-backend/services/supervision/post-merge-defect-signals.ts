/**
 * PostMergeDefectSignals
 *
 * Pure judgement of whether an auto-merged task showed a defect after merge,
 * one function per signal, plus de-duplication of signals per task.
 * Not responsible for fetching anything (DB, `gh`, git): callers pass already
 * fetched values, and `null` means "not fetched" which is never read as "clean".
 */

export const DEFECT_SIGNAL_KINDS = [
  'revert',
  'ci_first_red',
  'fix_reference',
  'concern_reference',
] as const;
export type DefectSignalKind = (typeof DEFECT_SIGNAL_KINDS)[number];
export type SignalStatus = 'counted' | 'not_counted' | 'undeterminable';

/** Display priority of the primary signal: revert > ci_first_red > fix_reference. */
export const PRIMARY_SIGNAL_ORDER: readonly DefectSignalKind[] = [
  'revert',
  'ci_first_red',
  'fix_reference',
];
/** Commit type that marks a follow-up as a fix (conventional commits). */
export const FIX_COMMIT_PATTERN = /^fix(\([^)]*\))?!?:/i;
/** failureKind value recorded by PrOutcome when a merge was rolled back. */
export const ROLLBACK_FAILURE_KIND = 'rollback_72h';

/** One signal's verdict for one task. */
export interface SignalResult {
  kind: DefectSignalKind;
  status: SignalStatus;
  /** Commit SHAs, CI run SHAs or concern ids that justify the verdict (counted only). */
  evidence: string[];
  reason: string;
}

/** One CI run on the develop branch. */
export interface CiRun {
  sha: string;
  conclusion: string;
  failedJobs: string[];
  createdAt: string;
  /** How many merges the run covers; >1 makes attribution ambiguous. */
  mergesInRun: number;
}

/** One commit that landed after the merge. */
export interface FollowUpCommit {
  sha: string;
  message: string;
  committedAt: string;
}

const result = (
  kind: DefectSignalKind,
  status: SignalStatus,
  reason: string,
  evidence: string[] = [],
): SignalResult => ({ kind, status, evidence, reason });

/**
 * Signal (c): the merge was reverted or rolled back.
 *
 * @param input - Revert facts from PrOutcome / マージの取り消し情報
 * @returns Verdict / 判定
 */
export function judgeRevertSignal(input: {
  mergeSha: string | null;
  revertSha: string | null;
  failureKind: string | null;
}): SignalResult {
  if (input.revertSha) {
    return result('revert', 'counted', 'revert commit recorded', [input.revertSha]);
  }
  if (input.failureKind === ROLLBACK_FAILURE_KIND) {
    return result(
      'revert',
      'counted',
      'rolled back within 72h',
      input.mergeSha ? [input.mergeSha] : [],
    );
  }
  if (!input.mergeSha) {
    return result('revert', 'undeterminable', 'merge sha unknown and no revert info');
  }
  return result('revert', 'not_counted', 'no revert recorded');
}

/**
 * Signal (a): develop CI turned red at this merge for the first time.
 *
 * @param input - Merge SHA, fetched runs (`null` = not fetched), known external-cause job names / マージSHA・CI履歴・外部要因ジョブ名
 * @returns Verdict / 判定
 */
export function judgeCiFirstRedSignal(input: {
  mergeSha: string | null;
  runs: CiRun[] | null;
  externalJobs: readonly string[];
}): SignalResult {
  const k = 'ci_first_red';
  if (input.runs === null) return result(k, 'undeterminable', 'CI history not fetched');
  if (!input.mergeSha) return result(k, 'undeterminable', 'merge sha unknown');
  if (input.runs.some((r) => Number.isNaN(Date.parse(r.createdAt)))) {
    return result(k, 'undeterminable', 'a CI run has an unparseable createdAt');
  }
  const sorted = [...input.runs].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  // Latest run of the sha wins: a green re-run after a flaky red means the merge is fine.
  let idx = -1;
  sorted.forEach((r, i) => {
    if (r.sha === input.mergeSha) idx = i;
  });
  if (idx < 0) return result(k, 'undeterminable', 'no CI run for the merge commit');
  const run = sorted[idx];
  if (run.conclusion === 'success') return result(k, 'not_counted', 'CI run succeeded');
  if (run.conclusion !== 'failure') return result(k, 'undeterminable', `CI run ${run.conclusion}`);
  if (run.mergesInRun > 1) return result(k, 'undeterminable', 'run covers several merges');
  if (run.failedJobs.length > 0 && run.failedJobs.every((j) => input.externalJobs.includes(j))) {
    return result(k, 'not_counted', 'only known external-cause jobs failed');
  }
  const before = sorted
    .slice(0, idx)
    .filter((r) => r.conclusion !== 'cancelled' && r.sha !== input.mergeSha);
  const previous = before[before.length - 1];
  if (!previous) return result(k, 'undeterminable', 'no earlier run to compare against');
  if (previous.conclusion !== 'success') {
    return result(k, 'not_counted', 'CI was already red before this merge');
  }
  return result(k, 'counted', 'first red after a green run', [run.sha]);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Signal (b): a later fix commit explicitly references the task or its PR.
 * Uses explicit references only (no blame), and ignores commits at or before the merge.
 *
 * @param input - Task id, PR number, merge time, later commits (`null` = not fetched) / タスクID・PR番号・マージ時刻・以降のコミット
 * @returns Verdict / 判定
 */
export function judgeFixReferenceSignal(input: {
  taskId: number;
  prNumber: number | null;
  mergedAt: string;
  commits: FollowUpCommit[] | null;
}): SignalResult {
  const k = 'fix_reference';
  if (input.commits === null) return result(k, 'undeterminable', 'commit list not fetched');
  const refs = [new RegExp(`(?<![\\w])(?:t|task-)${escapeRe(String(input.taskId))}(?!\\d)`, 'i')];
  if (input.prNumber !== null) {
    refs.push(new RegExp(`(?<![\\w])#${escapeRe(String(input.prNumber))}(?!\\d)`));
  }
  const mergedAt = Date.parse(input.mergedAt);
  if (
    Number.isNaN(mergedAt) ||
    input.commits.some((c) => Number.isNaN(Date.parse(c.committedAt)))
  ) {
    return result(k, 'undeterminable', 'unparseable timestamp');
  }
  const hits = input.commits.filter(
    (c) =>
      Date.parse(c.committedAt) > mergedAt &&
      FIX_COMMIT_PATTERN.test(c.message.trim()) &&
      refs.some((re) => re.test(c.message)),
  );
  if (hits.length === 0)
    return result(k, 'not_counted', 'no later fix commit references this task');
  return result(
    k,
    'counted',
    'later fix commit references this task',
    hits.map((c) => c.sha),
  );
}

/**
 * Signal (d): concerns filed against the task. Reference display only, never counted,
 * because most concerns are out-of-scope remarks rather than post-merge defects.
 *
 * @param input - Concern ids filed with this task as origin / このタスクを起点に起票された懸念ID
 * @returns Always `not_counted` / 常に not_counted
 */
export function judgeConcernReferenceSignal(input: { concernIds: string[] }): SignalResult {
  return result(
    'concern_reference',
    'not_counted',
    `参考表示のみ（${input.concernIds.length}件、数えない）`,
  );
}

/** A task counted as a post-merge defect, with every counted signal kept as evidence. */
export interface MergedDefect {
  taskId: number;
  primary: DefectSignalKind;
  signals: SignalResult[];
}

export interface MergeDefectSignalsOutput {
  defects: MergedDefect[];
  undeterminable: Array<{ taskId: number; kind: DefectSignalKind; reason: string }>;
}

/**
 * Collapses per-signal verdicts into one defect per task.
 *
 * @param entries - Verdicts tagged with task id / タスクID付きの判定
 * @returns One defect per task and the undeterminable signals of non-defect tasks / タスクごと1件の不具合と判定不能
 */
export function mergeDefectSignals(
  entries: Array<{ taskId: number; signal: SignalResult }>,
): MergeDefectSignalsOutput {
  const byTask = new Map<number, SignalResult[]>();
  for (const e of entries) byTask.set(e.taskId, [...(byTask.get(e.taskId) ?? []), e.signal]);
  const defects: MergedDefect[] = [];
  const undeterminable: MergeDefectSignalsOutput['undeterminable'] = [];
  for (const [taskId, signals] of byTask) {
    const counted = signals.filter((s) => s.status === 'counted');
    if (counted.length > 0) {
      const primary =
        PRIMARY_SIGNAL_ORDER.find((p) => counted.some((s) => s.kind === p)) ?? counted[0].kind;
      defects.push({ taskId, primary, signals: counted });
      continue;
    }
    for (const s of signals) {
      if (s.status === 'undeterminable') {
        undeterminable.push({ taskId, kind: s.kind, reason: s.reason });
      }
    }
  }
  return { defects, undeterminable };
}
