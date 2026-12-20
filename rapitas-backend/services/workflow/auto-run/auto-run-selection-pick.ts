/**
 * auto-run-selection-pick
 *
 * The candidate walk of selectNextTask over the ordered candidates: a parked
 * candidate whose wait still holds never takes a slot (task 1600), then the
 * parallel-safety filter or the open-PR deferral (task 573 B) picks one, and a
 * chosen candidate whose parked wait ended is claimed before it is returned.
 * A long-refused any-scoped task narrows the candidates first (task 1777), and a
 * task answered mid-implementation goes before unstarted work (task 1857).
 * Split out of auto-run-selection.ts (file-size limit). Not responsible for
 * reading or ordering the candidates.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import type { ParallelFilter, ParallelRejection } from './parallel/parallel-types';
import type { ScopeOverlapContext, SelectionResult } from './auto-run-selection-types';
import { hasScopeOverlap, openPrFilesExcept } from './auto-run-scope-overlap';
import { isPublishWaitParked } from '../github-outage/publish-wait-records';
import { pickWithParallelFilter } from './auto-run-selection-parallel';
import {
  PARKED_CLAIM_LOST,
  PARKED_READ_FAILED,
  claimReleasedParked,
  readParkedGate,
  type ParkedGate,
  type ParkedSelectionDeps,
} from './parallel/parked-selection';
import {
  findAnsweredResumes,
  putAnsweredFirst,
  recordAnsweredOutcome,
} from './answered-resume-priority';
import { planSoloDrain } from './parallel/solo-drain/solo-drain';
import { putSupervisorPicksFirst } from './supervisor-pick';

/** Fields of a candidate the walk reads. */
export interface PickCandidate {
  id: number;
  status: string;
  workflowStatus: string | null;
  /** Stored labels (JSON string array); carries the supervisor pick. */
  labels?: string | null;
  workflowMode?: string | null;
}

/** How to pick among the candidates that may take a slot. */
export interface PickOptions {
  parallelFilter?: ParallelFilter;
  scopeOverlap?: ScopeOverlapContext;
  parked?: ParkedSelectionDeps;
  /** Task 1820: urgent/high candidates past the aging threshold; they go before released parks. */
  agedIds?: number[];
  /** Clock of the solo wait (task 1777); tests only. / テスト用の時計 */
  now?: () => Date;
  /** Task 2098: judge only — claim no parked mark and record nothing. / 読み取り専用 */
  readOnly?: boolean;
}

/**
 * Open-PR deferral without a parallel filter (task 573 B): the first candidate
 * whose plan files avoid the open auto-PR files; no plan = never deferred; all
 * overlap = the first candidate, unless the wait is strict (task 1568).
 *
 * @param eligible - Ordered candidates / 並べ替え済みの候補
 * @param scopeOverlap - Open-PR context / オープンPRの文脈
 * @returns Selection result / 選定結果
 */
export async function pickWithScopeOverlap(
  eligible: PickCandidate[],
  scopeOverlap?: ScopeOverlapContext,
): Promise<SelectionResult> {
  if (eligible.length === 0) return { found: false, reason: 'all_done' };
  if (scopeOverlap && scopeOverlap.openPrFiles.length > 0) {
    const deferred: number[] = [];
    for (const candidate of eligible) {
      // In-progress tasks own a worktree with partial work (task 905, 2026-09-13):
      // the deferral keeps NEW work off an open auto-PR's files, never strands them.
      const planFiles =
        candidate.status === 'in-progress'
          ? []
          : await scopeOverlap.getPlanFiles(candidate.id).catch(() => []);
      if (
        planFiles.length === 0 ||
        !hasScopeOverlap(planFiles, openPrFilesExcept(scopeOverlap, candidate.id))
      ) {
        const hit = { found: true as const, taskId: candidate.id };
        return deferred.length > 0 ? { ...hit, deferred } : hit;
      }
      deferred.push(candidate.id);
    }
    if (scopeOverlap.strict) return { found: false, reason: 'all_overlap_deferred', deferred };
  }
  return { found: true, taskId: eligible[0]!.id };
}

function withRejections(result: SelectionResult, own: ParallelRejection[]): SelectionResult {
  const rejected = [...own, ...(result.rejected ?? [])];
  return rejected.length > 0 ? { ...result, rejected } : result;
}

/**
 * Pick the candidate that takes the slot. Parked candidates that still wait are
 * refused up front, so neither the filter nor the all-overlap fallback can pick
 * one; when nothing else remains the result is `parallel_conflict` (work exists,
 * so no refill and no idle). An unreadable queue refuses every candidate.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being selected for / 選定中のテーマ
 * @param eligible - Ordered candidates / 並べ替え済みの候補
 * @param options - Filter, open-PR context and test overrides / 判定の指定
 * @returns Selection result / 選定結果
 */
export async function pickSelectableCandidate(
  prisma: PrismaClient,
  themeId: number,
  eligible: PickCandidate[],
  options: PickOptions = {},
): Promise<SelectionResult> {
  // Read before the solo wait narrows the pool: an answered task it leaves out is still logged.
  let gate: ParkedGate | null = null;
  let readError = '';
  try {
    const ids = eligible.map((c) => c.id);
    gate = await readParkedGate(prisma, themeId, ids, options.parked);
  } catch (err) {
    readError = String(err).slice(0, 200);
  }
  const answered = gate
    ? await findAnsweredResumes(prisma, eligible, gate.released)
    : new Set<number>();
  const solo = await planSoloDrain(prisma, themeId, eligible, options);
  let result = solo.refusal;
  if (!result) {
    result = await solo.settle(
      gate
        ? await walkCandidates(prisma, solo.pool, gate, answered, options)
        : {
            found: false,
            reason: 'parallel_conflict',
            rejected: solo.pool.map((c) => ({
              taskId: c.id,
              reason: PARKED_READ_FAILED,
              detail: readError,
            })),
          },
    );
  }
  if (!options.readOnly) {
    recordAnsweredOutcome(themeId, answered, result, new Set(solo.pool.map((c) => c.id)));
  }
  return result;
}

async function walkCandidates(
  prisma: PrismaClient,
  eligible: PickCandidate[],
  gate: ParkedGate,
  answered: ReadonlySet<number>,
  options: PickOptions,
): Promise<SelectionResult> {
  const inPool = new Set(eligible.map((c) => c.id));
  const own: ParallelRejection[] = gate.held.filter((r) => inPool.has(r.taskId));
  const heldIds = new Set(own.map((r) => r.taskId));
  // Task 1732: only an in-progress task can be waiting to publish.
  for (const c of eligible) {
    if (c.status !== 'in-progress' || heldIds.has(c.id)) continue;
    if (!(await isPublishWaitParked(prisma, c.id))) continue;
    heldIds.add(c.id);
    own.push({
      taskId: c.id,
      reason: 'publish_outage_wait',
      detail: 'GitHub の障害による公開待ち',
    });
  }
  let remaining = eligible.filter((c) => !heldIds.has(c.id));
  // Task 1820: an aged task that is not a park returning to the slot is evaluated before every
  // released park, even a park that has itself waited past the threshold (1600 keeps its slot
  // for parks only while nobody else has waited that long). Stable: the order inside each group
  // is unchanged.
  if (options.agedIds?.length) {
    const aged = new Set(options.agedIds);
    const first = (c: PickCandidate) => aged.has(c.id) && !gate.released.has(c.id);
    remaining = [...remaining.filter(first), ...remaining.filter((c) => !first(c))];
  }
  // Task 1857: after the aged reorder, so partial work also goes before an aged unstarted task.
  remaining = putAnsweredFirst(remaining, answered);
  // NOTE: After the aged reorder, which otherwise puts aged tasks back ahead of the pick
  // (aged 1654 was judged before the pick 1781 on 2026-12-08).
  remaining = putSupervisorPicksFirst(remaining);

  // Bounded: every pass either returns or drops one candidate.
  for (;;) {
    if (remaining.length === 0) {
      return { found: false, reason: 'parallel_conflict', rejected: own };
    }
    const result = options.parallelFilter
      ? await pickWithParallelFilter(remaining, options.parallelFilter, options.scopeOverlap)
      : await pickWithScopeOverlap(remaining, options.scopeOverlap);
    if (!result.found) return withRejections(result, own);
    const parked = gate.released.get(result.taskId);
    if (!parked || options.readOnly) return withRejections(result, own);
    const chosen = remaining.find((c) => c.id === result.taskId);
    if (await claimReleasedParked(prisma, parked, chosen?.workflowStatus ?? null, options.parked)) {
      return withRejections(result, own);
    }
    own.push({
      taskId: result.taskId,
      reason: PARKED_CLAIM_LOST,
      detail: 'parked mark changed or the re-check mark could not be written',
    });
    remaining = remaining.filter((c) => c.id !== result.taskId);
  }
}
