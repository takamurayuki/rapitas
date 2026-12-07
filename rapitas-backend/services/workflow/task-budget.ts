/**
 * task-budget
 *
 * Per-task spend backstop for model routing. Answers "has this task already
 * spent enough that it must stop buying expensive phases?" from the costs
 * recorded on its own executions.
 *
 * Exists because nothing bounded a single task's spend: task 658 ran four
 * phases on a premium model for $50.04 and no part of the system noticed. The
 * floors all push the tier UP and the evidence cap only nudges it down by one
 * step, so a mis-set floor could repeat itself every phase. This is the one
 * signal that overrides every floor.
 *
 * Not responsible for stopping the task — a task must still be able to finish;
 * it only makes the remaining phases cheaper.
 */

import { prisma } from '../../config/database';

// boundary-tests: manual — this resolver always HAS an answer (a task with no
// spend is a valid state, not a missing row), so it returns a state object
// rather than null and the generated null-contract template does not apply.
// See task-budget.boundary.test.ts.
import { createLogger } from '../../config/logger';
import type { ModelTier } from '../ai/model-discovery';
import { rollUpTaskSpend } from './task-spend-rollup';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

const log = createLogger('task-budget');

/** Spend after which a task stops buying premium phases. 0 disables the cap. */
function budgetUsd(): number {
  const v = parseFloat(process.env.RAPITAS_TASK_BUDGET_USD ?? '');
  return Number.isFinite(v) && v >= 0 ? v : 25;
}

/**
 * Multiple of the budget past which the cap tightens again. A task this far
 * over is not merely expensive — something is looping.
 */
function hardMultiple(): number {
  const v = parseFloat(process.env.RAPITAS_TASK_BUDGET_HARD_MULTIPLE ?? '');
  return Number.isFinite(v) && v >= 1 ? v : 2;
}

/**
 * Multiple of the budget at which the cap drops to economy, for the budget
 * notices that must fire at the same point.
 *
 * @returns The hard multiple (default 2) / 格下げの倍率
 */
export function taskBudgetHardMultiple(): number {
  return hardMultiple();
}

/** The budget a task is held to, and where it came from. */
export interface EffectiveTaskBudget {
  budgetUsd: number;
  source: 'env' | 'override';
}

/**
 * The task's effective budget: its newest per-task override, else the env
 * budget. Shared by the routing cap and the iteration budget's cost halt so a
 * raised budget never lifts one and leaves the other at the old figure.
 *
 * An unreadable override falls back to the env budget — a DB blip must not
 * change routing — and is logged.
 *
 * @param taskId - Task to resolve / 対象タスクID
 * @returns Budget in USD and its source / 予算額とその出どころ
 */
export async function resolveTaskBudgetUsd(taskId: number): Promise<EffectiveTaskBudget> {
  try {
    // Lazy: the override module records and resumes as well, and this module
    // is loaded by role routing under many partial test mocks.
    const { readTaskBudgetOverride } = await import('./task-budget-override');
    const override = await readTaskBudgetOverride(taskId);
    if (override !== null) return { budgetUsd: override, source: 'override' };
  } catch (err) {
    log.warn({ err, taskId }, '[task-budget] override lookup failed — using the env budget');
  }
  return { budgetUsd: budgetUsd(), source: 'env' };
}

/** A task's spend and the ceiling it implies. */
export interface TaskBudgetState {
  spentUsd: number;
  budgetUsd: number;
  /** Ceiling for the next phase, or undefined while the task is within budget. */
  capTier?: ModelTier;
  reason?: string;
  /**
   * True when the spend lookup itself failed (DB unreachable) — `spentUsd`
   * is a placeholder, not a measured zero. `capTier` is left unset in this
   * case: tier judgement is deferred, not resolved to "no ceiling".
   */
  spendUnknown?: boolean;
  /** Failure reason plus the resume condition. Set only when spendUnknown is true. */
  unknownReason?: string;
  /** Whether `budgetUsd` is the env budget or the task's own override. */
  budgetSource?: 'env' | 'override';
}

/**
 * Coerce a recorded costUsd (Prisma Decimal | number | string) to a number.
 *
 * @param v - Raw column value. / 生のカラム値
 * @returns Finite non-negative number, 0 when unparseable. / 数値化した値
 */
function coerceCost(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : 0;
  if (v === null || v === undefined) return 0;
  const n = Number.parseFloat(String(v).replace(/"/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Read every cost row of a task and roll it up.
 *
 * Always reads the FULL history even for a windowed total: `costUsd` holds the
 * CLI's session-cumulative `total_cost_usd`, so a chain that began before the
 * window has to be walked from its start or its first in-window row drags the
 * earlier spend in. {@link rollUpTaskSpend} applies the window to the
 * increments instead.
 *
 * @param taskId - Task to total. / 対象タスクID
 * @param since - Window start, or null for the lifetime. / 集計開始時刻
 * @returns Total spend in USD. / 合計コスト
 * @throws Propagates the underlying Prisma error on a failed read. / DB読み取り失敗時に例外を伝播
 */
async function readTaskSpendUsd(taskId: number, since: Date | null): Promise<number> {
  // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
  const ofTask = await taskExecutionFilter(prisma, taskId);
  const rows = ofTask
    ? await prisma.agentExecution.findMany({
        where: ofTask,
        select: { costUsd: true, claudeSessionId: true, startedAt: true },
      })
    : [];
  return rollUpTaskSpend(
    rows.map((r) => ({
      costUsd: coerceCost(r.costUsd),
      claudeSessionId: r.claudeSessionId,
      startedAt: r.startedAt,
    })),
    since,
  );
}

/**
 * Total USD already recorded against a task's executions.
 *
 * Rejects on a DB read failure instead of silently returning 0 — a failed
 * lookup is NOT zero spend, and resolving it to zero here used to erase the
 * ceiling this backstop exists to impose (the caller could not tell "no
 * spend" from "could not check"). {@link resolveTaskBudgetCap} is the sole
 * caller and is the layer that decides how to treat this failure.
 *
 * @param taskId - Task to total. / 対象タスクID
 * @returns Rolled-up spend. / 合計コスト
 * @throws Propagates the underlying Prisma error on a failed read. / DB読み取り失敗時に例外を伝播
 */
export async function getTaskSpendUsd(taskId: number): Promise<number> {
  return readTaskSpendUsd(taskId, null);
}

/**
 * USD recorded against a task's executions that started at or after `since`
 * (executions with no startedAt are counted — they are pending, not old).
 *
 * Exists for the iteration budget's HARD stop (task-iteration-budget.ts):
 * unlike {@link resolveTaskBudgetCap}'s graduated cap, that stop must honour
 * the iteration window, otherwise a task whose lifetime spend once crossed
 * the budget is re-halted on every selection after a retry / answered
 * question (task 996, 2026-09-20: $34.76 lifetime, $0 since the reset, halted
 * again 7 minutes after resume).
 *
 * @param taskId - Task to total. / 対象タスクID
 * @param since - Window start; null means the whole lifetime. / 集計開始時刻
 * @returns Sum of costUsd within the window. / 窓内の合計コスト
 * @throws Propagates the underlying Prisma error on a failed read. / DB読み取り失敗時に例外を伝播
 */
export async function getTaskSpendUsdSince(taskId: number, since: Date | null): Promise<number> {
  return readTaskSpendUsd(taskId, since);
}

/**
 * Resolve the spend ceiling for a task's NEXT phase.
 *
 * Deliberately graduated rather than a hard stop: over budget the task keeps
 * running on a standard model, and only a task that is running away (past the
 * hard multiple) drops to economy. A task must always be able to finish —
 * stranding it mid-workflow costs more than the phase it would have run.
 *
 * @param taskId - Task about to dispatch a phase. / これからフェーズを実行するタスク
 * @returns Spend state, including a capTier once the budget is exceeded. / 予算状態
 */
export async function resolveTaskBudgetCap(taskId: number): Promise<TaskBudgetState> {
  const { budgetUsd: budget, source: budgetSource } = await resolveTaskBudgetUsd(taskId);

  let spentUsd: number;
  try {
    spentUsd = await getTaskSpendUsd(taskId);
  } catch (err) {
    // Fail open on the CEILING (a DB blip must not throttle every task), but
    // never on the FACT that the ceiling could not be checked: capTier stays
    // unset (this phase runs at whatever tier the floors already picked) and
    // the failure plus its resume condition are recorded instead of being
    // reported as a measured $0 spend. resolveTaskBudgetCap has no cache, so
    // the very next call (the next phase dispatch) re-reads the DB — once it
    // recovers, tier judgement resumes automatically without any extra retry
    // mechanism.
    const detail = err instanceof Error ? err.message : String(err);
    const unknownReason = `支出取得に失敗（${detail}）— tier判定を保留し既存tierを維持。次回のフェーズディスパッチ時にDBが回復していれば自動的に正常判定へ復帰する`;
    log.warn(
      { err, taskId },
      '[task-budget] spend lookup failed — deferring tier judgement, not treating as $0 spend',
    );
    return { spentUsd: 0, budgetUsd: budget, budgetSource, spendUnknown: true, unknownReason };
  }

  if (budget <= 0) return { spentUsd, budgetUsd: budget, budgetSource };

  if (spentUsd >= budget * hardMultiple()) {
    const state: TaskBudgetState = {
      spentUsd,
      budgetUsd: budget,
      budgetSource,
      capTier: 'economy',
      reason: `タスク予算の${hardMultiple()}倍超過($${spentUsd.toFixed(2)}/$${budget})`,
    };
    log.warn({ taskId, ...state }, '[task-budget] runaway spend — capping at economy');
    return state;
  }

  if (spentUsd >= budget) {
    const state: TaskBudgetState = {
      spentUsd,
      budgetUsd: budget,
      budgetSource,
      capTier: 'standard',
      reason: `タスク予算超過($${spentUsd.toFixed(2)}/$${budget})`,
    };
    log.info({ taskId, ...state }, '[task-budget] over budget — capping at standard');
    return state;
  }

  return { spentUsd, budgetUsd: budget, budgetSource };
}
