/**
 * implementer-escalation
 *
 * Decides whether the implementer has been MEASURED to be short of capability:
 * it compares the recorded verification results (`verification_measured`) of
 * consecutive standard-tier implementer runs, and derives the tier ceiling the
 * implementer routes under. Never reads a bounce reason or any prose; an
 * unreadable value never escalates. Not responsible for the other floors
 * (routing-policy.ts) or for running the verifier.
 */
import { createLogger } from '../../config/logger';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import type { VerificationCheck } from '../agents/verification/verification-check-types';
import type { ModelTier } from '../ai/model-discovery/types';
import { executorRefOf } from '../ai/model-tier-table/executor-ref';
import type { RepairCauseSummary } from './repair-escalation';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

const log = createLogger('workflow:implementer-escalation');

/** Transitions that mean the work itself changed: a new or revised plan. */
export const PLAN_CHANGE_CAUSES = [
  'plan_invalid_replan',
  'plan_revision_requested',
  'requirement_evidence_replan',
];

/** Checks run by machines whose failure count measures the implementation. */
const MACHINE_CHECKS = ['typecheck', 'lint', 'test'] as const;

const TEST_PATH_RE = /(\.(test|spec)\.[cm]?[jt]sx?|_test\.(go|py)|(^|\/)test_[^/]+\.py)$/;

const MAX_LISTED_FILES = 3;
const MEASUREMENT_LIMIT = 100;

/** Why the implementer's tier was raised: the measure and its before→after values. */
export interface ImplementerEscalation {
  reason: string;
}

/** The parts of one recorded measurement the judgement reads. */
export interface MeasurementSample {
  measuredAt: string;
  result: { checks: VerificationCheck[]; changedFiles?: string[] };
}

/** One implementer execution record. */
export interface ImplementerRun {
  modelName: string | null;
  createdAt: Date;
}

const norm = (p: string): string => p.replace(/\\/g, '/');

/** The entries of a check by name, or null when any of them cannot be trusted. */
function readable(sample: MeasurementSample, name: string): VerificationCheck[] | null {
  const entries = sample.result.checks.filter((c) => c?.name === name);
  const tainted = entries.some(
    (c) =>
      c.unverifiable ||
      c.indeterminate ||
      c.notExecuted ||
      c.advisory ||
      c.timingNote ||
      c.cause ||
      !Number.isFinite(c.errorCount),
  );
  const ran = entries.filter((c) => c.ran);
  return !tainted && ran.length > 0 ? ran : null;
}

/** Failing test files actually named by the runner (not the hint's stand-ins). */
function failingTestFiles(sample: MeasurementSample): string[] {
  const changed = new Set((sample.result.changedFiles ?? []).map(norm));
  return (readable(sample, 'test') ?? []).flatMap((check) => {
    const files = [...new Set((check.failureFiles ?? []).map(norm))];
    // NOTE: failure-hints.ts fills failureFiles with EVERY changed file when
    // the output named none — that stand-in is not a measured failure.
    const standIn =
      files.length >= 2 && files.length === changed.size && files.every((f) => changed.has(f));
    if (standIn) return [];
    const before = (check.preExistingFailures ?? []).map(norm);
    return files.filter(
      (f) =>
        TEST_PATH_RE.test(f) &&
        !before.some((p) => f === p || f.endsWith(`/${p}`) || p.endsWith(`/${f}`)),
    );
  });
}

/** Failure-count evidence between two measurements, or null. */
function countEvidence(prev: MeasurementSample, next: MeasurementSample): string | null {
  let before = 0;
  let after = 0;
  const names: string[] = [];
  for (const name of MACHINE_CHECKS) {
    const a = readable(prev, name);
    const b = readable(next, name);
    if (!a || !b) continue;
    const x = a.reduce((sum, c) => sum + c.errorCount, 0);
    const y = b.reduce((sum, c) => sum + c.errorCount, 0);
    before += x;
    after += y;
    if (x > 0 || y > 0) names.push(name);
  }
  if (before <= 0 || after < before) return null;
  return `機械の検査の失敗件数(${names.join('・')}) ${before}→${after}`;
}

/** Same-failing-test-file evidence between two measurements, or null. */
function testFileEvidence(prev: MeasurementSample, next: MeasurementSample): string | null {
  const a = failingTestFiles(prev);
  const b = failingTestFiles(next);
  const common = new Set(a.filter((f) => b.includes(f)));
  if (common.size === 0) return null;
  // Common files first, so the one that decided it is never cut from the list.
  const list = (files: string[]) =>
    [...files.filter((f) => common.has(f)), ...files.filter((f) => !common.has(f))]
      .slice(0, MAX_LISTED_FILES)
      .join(', ');
  return `test.failureFiles [${list(a)}]→[${list(b)}]`;
}

/**
 * Judge from the records whether two standard-tier implementations in a row
 * left the same measured failures. The oldest qualifying pair is returned, so
 * the escalation persists (with stable values) without storing any state.
 *
 * @param measurements - Recorded measurements of the task / タスクの実測
 * @param runs - Implementer execution records / 実装役の実行記録
 * @returns The evidence, or null to stay on standard / 根拠。上げないなら null
 */
export function judgeImplementerEscalation(
  measurements: MeasurementSample[],
  runs: ImplementerRun[],
): ImplementerEscalation | null {
  const orderedRuns = [...runs].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  // One entry per run (its latest measurement): a verifier re-run is not a
  // second implementation.
  const byRun = new Map<ImplementerRun, MeasurementSample>();
  [...measurements]
    .sort((a, b) => Date.parse(a.measuredAt) - Date.parse(b.measuredAt))
    .forEach((m) => {
      const measuredAt = Date.parse(m.measuredAt);
      const run = orderedRuns.filter((r) => r.createdAt.getTime() < measuredAt).slice(-1)[0];
      if (run) byRun.set(run, m);
    });
  const isStandard = (run: ImplementerRun): boolean => {
    const ref = executorRefOf(run.modelName);
    return ref.verified && ref.tier === 'standard';
  };
  const items = [...byRun.entries()];
  for (let i = 1; i < items.length; i++) {
    const [prevRun, prev] = items[i - 1];
    const [nextRun, next] = items[i];
    if (!isStandard(prevRun) || !isStandard(nextRun)) continue;
    const found = [countEvidence(prev, next), testFileEvidence(prev, next)].filter(Boolean);
    if (found.length > 0) return { reason: `能力不足の実測: ${found.join(' / ')}` };
  }
  return null;
}

/** Read the records since the latest plan change and judge them. Throws on a read failure. */
async function readEscalation(taskId: number): Promise<ImplementerEscalation | null> {
  // Lazy: many routing tests load a partial database mock.
  const { prisma } = await import('../../config/database');
  const { queryEvents } = await import('../memory/timeline');
  const planChange = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: { in: PLAN_CHANGE_CAUSES } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  const since = planChange?.createdAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  // NOTE: Awaited one after the other, not Promise.all: a synchronous throw while
  // building the array would orphan the first rejection (unhandled in CI).
  const { events } = await queryEvents({
    eventType: 'verification_measured',
    correlationId: `task-${taskId}`,
    limit: MEASUREMENT_LIMIT,
  });
  const ofTask = await taskExecutionFilter(prisma, taskId, { mode: 'workflow-implementer' });
  const runs = ofTask
    ? await prisma.agentExecution.findMany({
        where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
        select: { modelName: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      })
    : [];
  const measurements = events
    .map((e) => e.payload as MeasurementSample | null)
    .filter(
      (m): m is MeasurementSample =>
        Array.isArray(m?.result?.checks) && Date.parse(m.measuredAt) > since,
    );
  return judgeImplementerEscalation(
    measurements,
    (runs ?? []).filter((r) => r.createdAt.getTime() > since),
  );
}

/**
 * Everything the implementer's route reads about earlier attempts. The bounce
 * counts are kept for the audit record only; only `escalation` raises the tier.
 * Never throws: an unreadable record means no escalation.
 *
 * @param role - Role being routed; others read nothing / ルーティング対象のロール
 * @param taskId - Task being routed / タスクID
 * @returns Bounce counts and the measured escalation / 差し戻し集計と実測の格上げ
 */
export async function loadImplementerSignals(
  role: string,
  taskId: number,
): Promise<{
  repairCauses: RepairCauseSummary | null;
  escalation: ImplementerEscalation | null;
}> {
  if (role !== 'implementer') return { repairCauses: null, escalation: null };
  const [repairCauses, escalation] = await Promise.all([
    import('./repair-escalation').then((m) => m.summarizeRepairCauses(taskId)).catch(() => null),
    readEscalation(taskId).catch((err) => {
      log.warn({ err, taskId }, 'measurements unreadable — implementer stays on standard');
      return null;
    }),
  ]);
  return { repairCauses, escalation };
}

/**
 * Tier ceiling of an implementer route: standard unless the measurements raised
 * it, and never above the budget ceiling.
 *
 * @param opts.escalation - Measured escalation, if any / 実測による格上げ
 * @param opts.budgetCapTier - Budget ceiling, if any / 予算の上限
 * @param opts.budgetReason - Why the budget ceiling was set / 予算上限の理由
 * @returns Router ceiling and the note the route's reason must carry / 上限と経路の理由に残す注記
 */
export function implementerCeiling(opts: {
  escalation: ImplementerEscalation | null;
  budgetCapTier?: ModelTier;
  budgetReason?: string;
}): { hardCapTier?: ModelTier; hardCapReason?: string; reasonNote: string } {
  const { escalation, budgetCapTier, budgetReason } = opts;
  if (escalation) {
    const capped = budgetCapTier && budgetCapTier !== 'premium';
    return {
      hardCapTier: budgetCapTier,
      hardCapReason: budgetCapTier ? budgetReason : undefined,
      reasonNote: capped
        ? `${escalation.reason} / 予算上限により premium は適用しない`
        : escalation.reason,
    };
  }
  const note = 'implementer は標準から始める方針（能力不足の実測がないため上限は standard）';
  const budgetWins = budgetCapTier && budgetCapTier !== 'premium';
  return {
    hardCapTier: budgetWins ? budgetCapTier : 'standard',
    hardCapReason: budgetWins ? budgetReason : note,
    reasonNote: note,
  };
}
