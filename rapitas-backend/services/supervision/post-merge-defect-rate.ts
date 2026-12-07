/**
 * PostMergeDefectRate
 *
 * Aggregates the post-merge defect signals of auto-merged tasks in a period into
 * counts, two rates, per-task evidence and undeterminable counts with reasons.
 * Not responsible for fetching (post-merge-defect-evidence) or per-signal judging
 * (post-merge-defect-signals).
 */
import {
  CallBudget,
  type CiHistoryFetcher,
  type FollowUpFetcher,
  type Limits,
  type MergedTask,
} from './post-merge-defect-evidence';
import {
  judgeCiFirstRedSignal,
  judgeFixReferenceSignal,
  judgeRevertSignal,
  mergeDefectSignals,
  type DefectSignalKind,
  type FollowUpCommit,
  type SignalResult,
} from './post-merge-defect-signals';

/** Injected collaborators; the production wiring lives in the route. */
export interface RateDeps {
  readPopulation: (from: Date, to: Date) => Promise<MergedTask[]>;
  fetchCiHistory: CiHistoryFetcher;
  fetchFollowUps: FollowUpFetcher;
  limits?: Limits;
  now?: () => number;
  externalJobs?: readonly string[];
}

export interface DefectEvidence {
  taskId: number;
  kind: string;
  primary: DefectSignalKind;
  mergedAt: string;
  mergeSha: string | null;
  prNumber: number | null;
  signals: Array<{ kind: DefectSignalKind; evidence: string[]; reason: string }>;
}

export interface PostMergeDefectReport {
  period: { from: string; to: string };
  totals: { autoMerged: number; defects: number; undeterminableTasks: number };
  rates: { withUndeterminable: number | null; excludingUndeterminable: number | null };
  defects: DefectEvidence[];
  undeterminable: {
    tasks: number;
    byReason: Record<string, number>;
    items: Array<{ taskId: number; kind: DefectSignalKind; reason: string }>;
  };
  byKind: Record<string, { autoMerged: number; defects: number }>;
}

/** Marker for a git log skipped because the budget ran out. */
const OVER = Symbol('over-budget');
const KNOWN_KINDS = ['feature', 'bugfix', 'chore'];
/** Judged signals; (d) concern_reference is display-only and has no input source yet. */
const JUDGED_KINDS: readonly DefectSignalKind[] = ['revert', 'ci_first_red', 'fix_reference'];

/**
 * Task kind from the branch prefix the agent system generates (`feature/`, `bugfix/`, `chore/`).
 *
 * @param branch - Head branch name or null / ブランチ名
 * @returns `feature` | `bugfix` | `chore` | `other` | `unknown`
 */
export function kindFromBranch(branch: string | null): string {
  if (!branch) return 'unknown';
  const prefix = branch.split('/')[0];
  return KNOWN_KINDS.includes(prefix) ? prefix : 'other';
}

/** One row per task: the latest merge wins so a re-merge is not counted twice. */
function dedupeLatest(rows: MergedTask[]): MergedTask[] {
  const byTask = new Map<number, MergedTask>();
  for (const r of rows) {
    const prev = byTask.get(r.taskId);
    if (!prev || Date.parse(r.mergedAt) >= Date.parse(prev.mergedAt)) byTask.set(r.taskId, r);
  }
  return [...byTask.values()];
}

const withReason = (s: SignalResult, reason: string | null): SignalResult =>
  reason && s.status === 'undeterminable' ? { ...s, reason } : s;

const rate = (n: number, d: number): number | null => (d === 0 ? null : n / d);

/**
 * Computes the post-merge defect rate for a period.
 *
 * @param input - Period (inclusive) / 期間
 * @param deps - Fetchers and limits / 取得関数と上限
 * @returns Counts, rates, per-task evidence and undeterminable reasons / 件数・率・根拠・判定不能
 */
export async function computePostMergeDefectRate(
  input: { from: Date; to: Date },
  deps: RateDeps,
): Promise<PostMergeDefectReport> {
  const merges = dedupeLatest(await deps.readPopulation(input.from, input.to));
  const budget = new CallBudget(deps.limits, deps.now);
  const ci = await deps.fetchCiHistory(merges, budget);
  const followUps = new Map<string, FollowUpCommit[] | null | typeof OVER>();
  const sinceIso = input.from.toISOString();
  const entries: Array<{ taskId: number; signal: SignalResult }> = [];

  for (const m of merges) {
    const outcome = ci.get(m.taskId) ?? { runs: null, reason: 'fetch_failed' as const };
    let commits: FollowUpCommit[] | null = null;
    let commitsReason: string | null = 'no_repo';
    if (m.cwd) {
      if (!followUps.has(m.cwd)) {
        // git log shares the call/time budget with gh so the whole request stays bounded.
        const fetched = budget.tryTake()
          ? await deps.fetchFollowUps(
              m.cwd,
              sinceIso,
              Math.max(1, Math.min(30_000, budget.remainingMs())),
            )
          : OVER;
        followUps.set(m.cwd, budget.expired() ? OVER : fetched);
      }
      const got = followUps.get(m.cwd) ?? null;
      commits = got === OVER ? null : got;
      commitsReason = got === OVER ? 'limit_exceeded' : commits === null ? 'fetch_failed' : null;
    }
    entries.push(
      { taskId: m.taskId, signal: judgeRevertSignal(m) },
      {
        taskId: m.taskId,
        signal: withReason(
          judgeCiFirstRedSignal({
            mergeSha: m.mergeSha,
            runs: outcome.runs,
            externalJobs: deps.externalJobs ?? [],
          }),
          outcome.reason,
        ),
      },
      {
        taskId: m.taskId,
        signal: withReason(
          judgeFixReferenceSignal({
            taskId: m.taskId,
            prNumber: m.prNumber,
            mergedAt: m.mergedAt,
            commits,
          }),
          commitsReason,
        ),
      },
    );
  }

  const merged = mergeDefectSignals(entries);
  const byTask = new Map(merges.map((m) => [m.taskId, m]));
  const defectIds = new Set(merged.defects.map((d) => d.taskId));
  // A task is undeterminable only when no judged signal could say anything and none counted.
  const fullyUndeterminable = merges.filter((m) => {
    if (defectIds.has(m.taskId)) return false;
    const own = entries.filter(
      (e) => e.taskId === m.taskId && JUDGED_KINDS.includes(e.signal.kind),
    );
    return own.every((e) => e.signal.status === 'undeterminable');
  });

  const defects: DefectEvidence[] = merged.defects.map((d) => {
    const m = byTask.get(d.taskId) as MergedTask;
    return {
      taskId: d.taskId,
      kind: kindFromBranch(m.branchName),
      primary: d.primary,
      mergedAt: m.mergedAt,
      mergeSha: m.mergeSha,
      prNumber: m.prNumber,
      signals: d.signals.map((s) => ({ kind: s.kind, evidence: s.evidence, reason: s.reason })),
    };
  });
  const byReason: Record<string, number> = {};
  for (const u of merged.undeterminable) byReason[u.reason] = (byReason[u.reason] ?? 0) + 1;
  const byKind: PostMergeDefectReport['byKind'] = {};
  for (const m of merges) {
    const k = kindFromBranch(m.branchName);
    byKind[k] = byKind[k] ?? { autoMerged: 0, defects: 0 };
    byKind[k].autoMerged += 1;
    if (defectIds.has(m.taskId)) byKind[k].defects += 1;
  }

  return {
    period: { from: input.from.toISOString(), to: input.to.toISOString() },
    totals: {
      autoMerged: merges.length,
      defects: defects.length,
      undeterminableTasks: fullyUndeterminable.length,
    },
    rates: {
      withUndeterminable: rate(defects.length, merges.length),
      excludingUndeterminable: rate(defects.length, merges.length - fullyUndeterminable.length),
    },
    defects,
    undeterminable: {
      tasks: fullyUndeterminable.length,
      byReason,
      items: merged.undeterminable,
    },
    byKind,
  };
}
