/**
 * task-budget-notice
 *
 * Tells a person when a task's spend nears or passes its EFFECTIVE budget
 * (per-task override, else the env budget): a warn notice at 1.5x, a hard
 * notice before a model downgraded at the hard multiple launches, and a hold
 * notice when the budget guard stops a verifier. Each notice links to the task
 * and spells out the override request, so the person told can raise the cap.
 * Not responsible for the decision to stop (budget-dispatch-guard.ts) or the
 * lifetime-tier notices (task-spend-notice.ts).
 *
 * Why. Task 1568 (2026-11-27) reached $82.39 against $40, was capped at
 * economy, and nobody was told until its verifier had already run and been
 * held as ineligible.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { taskBudgetHardMultiple } from './task-budget';

const log = createLogger('workflow:task-budget-notice');

/** Cause of a notice row; (stage, budgetUsd) in its metadata is the dedupe key. */
export const TASK_BUDGET_NOTICE_CAUSE = 'task_budget_notice';

/** Ratio of the effective budget at which the early warning fires. */
export const BUDGET_WARN_RATIO = 1.5;

/** A budget notice stage. */
export type BudgetNoticeStage = 'warn' | 'hard';

/** Input of {@link reportBudgetStageNotices}. */
export interface BudgetStageInput {
  taskId: number;
  spentUsd: number;
  budgetUsd: number;
  workflowStatus: string | null;
  /** The routed model about to launch; required for the hard notice. */
  launch?: { role: string; modelId: string | null };
}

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

/** Stages already noticed, keyed `stage:budgetUsd`; null when the ledger is unreadable. */
async function readNoticed(taskId: number): Promise<Set<string> | null> {
  try {
    const rows = await prisma.workflowTransition.findMany({
      where: { taskId, cause: TASK_BUDGET_NOTICE_CAUSE },
      select: { metadata: true },
    });
    const keys = new Set<string>();
    for (const row of rows) {
      const m = parseMetadata(row.metadata);
      if (m && typeof m.stage === 'string' && typeof m.budgetUsd === 'number') {
        keys.add(`${m.stage}:${m.budgetUsd}`);
      }
    }
    return keys;
  } catch (err) {
    log.warn({ err, taskId }, '[budget-notice] notice ledger unreadable — skipping the notice');
    return null;
  }
}

/**
 * The override request a person can send, for the notice body.
 *
 * @param taskId - Task to override / 対象タスクID
 * @param suggestedUsd - Example budget in the body / 例として示す予算
 * @returns Procedure text / 手順の文
 */
export function budgetOverrideProcedure(taskId: number, suggestedUsd: number): string {
  return (
    `上限を上げるには: curl -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/budget-override ` +
    `-H "Content-Type: application/json" -H "X-Rapitas-Source: operator" ` +
    `-d '{"budgetUsd":${Math.ceil(suggestedUsd)},"reason":"<10文字以上の理由>"}'`
  );
}

/**
 * Record the stage row; the notice is sent only when the row is written.
 *
 * NOTE: Not recordTransition — it swallows a write that failed twice, so a
 * missing row read as "recorded" and the same stage was notified again on the
 * next dispatch. This writes directly, retries once, and throws on failure.
 *
 * @throws {Error} When both write attempts fail / 2回とも書き込みに失敗した場合
 */
async function recordStage(
  input: BudgetStageInput,
  stage: BudgetNoticeStage,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const status = input.workflowStatus ?? 'draft';
  const data = {
    taskId: input.taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: TASK_BUDGET_NOTICE_CAUSE,
    metadata: JSON.stringify({
      stage,
      budgetUsd: input.budgetUsd,
      spentUsd: input.spentUsd,
      ...extra,
    }),
  };
  try {
    await prisma.workflowTransition.create({ data });
  } catch (err) {
    log.warn(
      { err, taskId: input.taskId, stage },
      '[budget-notice] stage row write failed — retrying once',
    );
    await prisma.workflowTransition.create({ data });
  }
}

/**
 * Send one notification and wait until it is stored. Never throws: a failed
 * notice must not fail the dispatch it precedes, but the caller must be able
 * to wait for it before launching the model.
 */
async function notify(
  taskId: number,
  title: string,
  message: string,
  extra: Record<string, unknown>,
): Promise<void> {
  try {
    const { createNotification } = await import('../communication/notification-service');
    await createNotification({
      type: 'system',
      title,
      message,
      link: `/?panel=${taskId}`,
      metadata: { taskId, ...extra, reason: TASK_BUDGET_NOTICE_CAUSE },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[budget-notice] notification failed');
  }
}

/**
 * Report the warn (1.5x) and hard (hard multiple, with a launch) stages once
 * per effective budget. Raising the budget changes the key, so the stages
 * re-arm. Never throws.
 *
 * @param input - Spend, effective budget and the launch about to happen / 費用・実効予算・起動予定
 * @returns Stages reported now, in order / 今回通知した段
 */
export async function reportBudgetStageNotices(
  input: BudgetStageInput,
): Promise<BudgetNoticeStage[]> {
  if (!(input.budgetUsd > 0)) return [];
  const multiple = taskBudgetHardMultiple();
  const due: BudgetNoticeStage[] = [];
  // A hard multiple at or below the warn ratio makes the warning meaningless.
  if (multiple > BUDGET_WARN_RATIO && input.spentUsd >= input.budgetUsd * BUDGET_WARN_RATIO) {
    due.push('warn');
  }
  if (input.launch && input.spentUsd >= input.budgetUsd * multiple) due.push('hard');
  if (due.length === 0) return [];

  const noticed = await readNoticed(input.taskId);
  if (noticed === null) return [];
  const reported: BudgetNoticeStage[] = [];
  const spent = input.spentUsd.toFixed(2);
  for (const stage of due) {
    if (noticed.has(`${stage}:${input.budgetUsd}`)) continue;
    try {
      await recordStage(input, stage);
    } catch (err) {
      log.warn({ err, taskId: input.taskId, stage }, '[budget-notice] stage row write failed');
      continue;
    }
    reported.push(stage);
    const procedure = budgetOverrideProcedure(input.taskId, input.budgetUsd * 2);
    if (stage === 'warn') {
      await notify(
        input.taskId,
        `タスク #${input.taskId} の費用が予算の${BUDGET_WARN_RATIO}倍に達しました`,
        `費用 $${spent} / 実効予算 $${input.budgetUsd}。予算の${multiple}倍で以降のフェーズは economy のモデルに格下げされ、検証役が実装役の格を下回ると検証の前に止まります。${procedure}`,
        { stage, spentUsd: input.spentUsd, budgetUsd: input.budgetUsd },
      );
    } else {
      await notify(
        input.taskId,
        `タスク #${input.taskId} は予算の${multiple}倍を超え、格下げしたモデルで起動します`,
        `費用 $${spent} / 実効予算 $${input.budgetUsd}。${input.launch?.role} を ${input.launch?.modelId ?? '既定のモデル'} で起動します。${procedure}`,
        { stage, spentUsd: input.spentUsd, budgetUsd: input.budgetUsd, ...input.launch },
      );
    }
  }
  return reported;
}

/** Input of {@link reportBudgetHoldNotice}. */
export interface BudgetHoldNoticeInput {
  taskId: number;
  spentUsd: number;
  budgetUsd: number;
  workflowStatus: string | null;
  role: string;
  modelId: string;
  executorModelId: string | null;
  detail: string;
}

/**
 * Tell a person the budget guard stopped a verifier before launch. Records
 * the hard stage too (instead of sending its launch notice, since nothing
 * launched), so a later launch at the same budget does not repeat it. Never throws.
 *
 * @param input - Hold details / 停止の内容
 */
export async function reportBudgetHoldNotice(input: BudgetHoldNoticeInput): Promise<void> {
  const noticed = await readNoticed(input.taskId);
  if (noticed && !noticed.has(`hard:${input.budgetUsd}`)) {
    await recordStage(input, 'hard', { held: true }).catch((err: unknown) =>
      log.warn({ err, taskId: input.taskId }, '[budget-notice] hard row write failed'),
    );
  }
  await notify(
    input.taskId,
    `タスク #${input.taskId} の検証を起動前に止めました（予算による格下げ）`,
    `費用 $${input.spentUsd.toFixed(2)} / 実効予算 $${input.budgetUsd}。` +
      `${input.role} は ${input.modelId} に格下げされ、実装役 ${input.executorModelId ?? '（未確認、premium とみなす）'} を下回るため起動していません（${input.detail}）。` +
      `上限を上げると実装はやり直さずに検証から再開します。${budgetOverrideProcedure(input.taskId, input.spentUsd)}`,
    {
      stage: 'hold',
      spentUsd: input.spentUsd,
      budgetUsd: input.budgetUsd,
      role: input.role,
      modelId: input.modelId,
      executorModelId: input.executorModelId,
    },
  );
}
