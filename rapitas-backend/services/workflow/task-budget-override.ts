/**
 * task-budget-override
 *
 * Per-task budget override recorded by a person: reads the effective override,
 * records a new one with its reason and source, and resumes a task that the
 * budget dispatch guard stopped before its verifier. Not responsible for the
 * cap itself (task-budget.ts) or for deciding when to stop (budget-dispatch-guard.ts).
 *
 * Why a ledger row and not a column. Task 1568 (2026-11-27) crossed twice the
 * shared $40 budget and the only way to lift its cap was to change
 * RAPITAS_TASK_BUDGET_USD and restart. A WorkflowTransition row needs no schema
 * change and keeps every past override as history; the newest row wins.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { getTaskSpendUsd, resolveTaskBudgetUsd, taskBudgetHardMultiple } from './task-budget';

const log = createLogger('workflow:task-budget-override');

/** Transition cause of an override row; the newest one is the task's budget. */
export const TASK_BUDGET_OVERRIDE_CAUSE = 'task_budget_override';

/** Human source of an override, as sent in X-Rapitas-Source. */
export type BudgetOverrideSource = 'ui' | 'operator';

/** Parse a JSON metadata column without throwing; SQLite stores it as text. */
function parseMetadata(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The task's newest budget override, or null when it has none.
 *
 * @param taskId - Task to read / 対象タスクID
 * @returns Override in USD, or null / 上書き額（無ければ null）
 * @throws Propagates the Prisma error on a failed read / DB読み取り失敗時に例外を伝播
 */
export async function readTaskBudgetOverride(taskId: number): Promise<number | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: TASK_BUDGET_OVERRIDE_CAUSE },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  const value = parseMetadata(row?.metadata)?.budgetUsd;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Input of {@link applyTaskBudgetOverride}. */
export interface BudgetOverrideInput {
  budgetUsd: number;
  reason: string;
  source: BudgetOverrideSource;
  /** Label recorded for the audit (ユーザー操作 / オペレーター代理). */
  actorLabel: string;
}

/** Outcome of {@link applyTaskBudgetOverride}. */
export type BudgetOverrideResult =
  | {
      ok: true;
      taskId: number;
      budgetUsd: number;
      previousBudgetUsd: number;
      source: BudgetOverrideSource;
      /** True when a budget verifier hold was released and the task re-queued. */
      resumed: boolean;
      /** True when the spend is still at or past the hard multiple of the new budget. */
      stillDowngraded: boolean;
    }
  | { ok: false; reason: 'not_found' | 'write_failed' };

/**
 * Record a per-task budget and resume the task when the budget guard stopped it.
 *
 * Order matters: the override row is written first, so a guard that runs
 * between the two steps already reads the new budget. The halt is released
 * only for the budget verifier hold — a cost or time halt is another
 * ceiling and stays (release-halt owns it).
 *
 * @param taskId - Task to override / 対象タスクID
 * @param input - New budget, reason and who asked / 新しい予算・理由・操作元
 * @returns Outcome, including whether the task was resumed / 結果（再開したか）
 */
export async function applyTaskBudgetOverride(
  taskId: number,
  input: BudgetOverrideInput,
): Promise<BudgetOverrideResult> {
  const task = (await prisma.task
    .findUnique({
      where: { id: taskId },
      select: { workflowStatus: true, themeId: true, haltReason: true },
    })
    .catch((err: unknown) => {
      log.warn({ err, taskId }, '[budget-override] task lookup failed');
      return null;
    })) as {
    workflowStatus: string | null;
    themeId: number | null;
    haltReason: string | null;
  } | null;
  if (!task) return { ok: false, reason: 'not_found' };

  const previous = await resolveTaskBudgetUsd(taskId);
  const status = task.workflowStatus ?? 'draft';
  // Written directly (not through recordTransition, which swallows failures):
  // an override the caller was told succeeded must exist.
  const written = await prisma.workflowTransition
    .create({
      data: {
        taskId,
        fromStatus: status,
        toStatus: status,
        actor: 'user',
        cause: TASK_BUDGET_OVERRIDE_CAUSE,
        metadata: JSON.stringify({
          budgetUsd: input.budgetUsd,
          previousBudgetUsd: previous.budgetUsd,
          reason: input.reason,
          source: input.source,
          actorLabel: input.actorLabel,
        }),
      },
    })
    .then(() => true)
    .catch((err: unknown) => {
      log.error({ err, taskId }, '[budget-override] override row write failed');
      return false;
    });
  if (!written) return { ok: false, reason: 'write_failed' };

  const resumed = await releaseBudgetHold(taskId, task, input).catch((err: unknown) => {
    log.warn({ err, taskId }, '[budget-override] hold release failed — the override stays');
    return false;
  });
  const stillDowngraded = await getTaskSpendUsd(taskId)
    .then((spent) => spent >= input.budgetUsd * taskBudgetHardMultiple())
    .catch(() => false);
  log.info(
    { taskId, budgetUsd: input.budgetUsd, source: input.source, resumed, stillDowngraded },
    '[budget-override] per-task budget recorded',
  );
  return {
    ok: true,
    taskId,
    budgetUsd: input.budgetUsd,
    previousBudgetUsd: previous.budgetUsd,
    source: input.source,
    resumed,
    stillDowngraded,
  };
}

/** Statuses a held verifier is resumed from; the verifier's entry status is in_progress. */
const RESUME_FROM = new Set(['in_progress', 'blocked']);

/**
 * Clear a budget verifier hold and re-queue the task at in_progress so the
 * verifier runs — never draft or plan_approved, which would redo the
 * implementation. The CAS on haltReason makes a double-submitted override
 * enqueue once.
 */
async function releaseBudgetHold(
  taskId: number,
  task: { workflowStatus: string | null; themeId: number | null; haltReason: string | null },
  input: BudgetOverrideInput,
): Promise<boolean> {
  // Lazy: the guard and halt-release pull in routing and review modules that
  // the budget reader (loaded by task-budget.ts on every route) does not need.
  const [{ BUDGET_VERIFIER_TIER_HOLD }, { HALT_RELEASED_CAUSE }] = await Promise.all([
    import('./budget-dispatch-guard'),
    import('./halt-release'),
  ]);
  if (task.haltReason !== BUDGET_VERIFIER_TIER_HOLD) return false;
  const reenter = RESUME_FROM.has(task.workflowStatus ?? '');
  const released = await prisma.task
    .updateMany({
      where: { id: taskId, haltReason: BUDGET_VERIFIER_TIER_HOLD },
      data: {
        haltReason: null,
        haltedAt: null,
        resumeCondition: null,
        ...(reenter ? { workflowStatus: 'in_progress', status: 'in-progress' } : {}),
      },
    })
    .then((r) => r.count === 1)
    .catch((err: unknown) => {
      log.warn({ err, taskId }, '[budget-override] hold release failed — the override stays');
      return false;
    });
  if (!released) return false;

  await recordTransition({
    taskId,
    fromStatus: task.workflowStatus ?? null,
    toStatus: reenter ? 'in_progress' : (task.workflowStatus ?? 'draft'),
    actor: 'user',
    cause: HALT_RELEASED_CAUSE,
    metadata: {
      previousHaltReason: BUDGET_VERIFIER_TIER_HOLD,
      hypothesis: `予算の上限を $${input.budgetUsd} に変更: ${input.reason}`,
      releasedBy: input.actorLabel,
      budgetOverride: true,
    },
  }).catch(() => {});

  try {
    const [{ WorkflowQueueService }, { WorkflowRunner }] = await Promise.all([
      import('./workflow-queue'),
      import('./workflow-runner'),
    ]);
    await WorkflowQueueService.getInstance()
      .enqueue({ taskId, themeId: task.themeId ?? undefined, priority: 50 })
      .catch((err: unknown) =>
        log.info({ err, taskId }, '[budget-override] re-verify not enqueued (already queued?)'),
      );
    WorkflowRunner.getInstance().startProcessing();
  } catch (err) {
    log.warn({ err, taskId }, '[budget-override] re-verify dispatch failed — auto-run picks it up');
  }
  return true;
}
