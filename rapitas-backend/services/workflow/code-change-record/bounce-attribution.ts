/**
 * code-change-record/bounce-attribution
 *
 * Splits bounces by what the previous implementer run of the same task did to
 * the code, and counts the implementer runs that ended with zero changes.
 * Shared by the bounce rate, the weekly loop metrics and the daily report so
 * their definitions cannot drift. Reads only; the record itself is written by
 * code-change-segment. Which causes count as a bounce is the caller's choice.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
// NOTE: not './index' — the barrel also loads the writing side and its logger.
import { readCodeChange } from './code-change-record';
import { taskExecutionFilter } from '../auto-run/task-execution-sessions';

const IMPLEMENTER_MODE = 'workflow-implementer';

/** Task ids per query: SQLite rejects statements with too many parameters. */
const TASK_ID_BATCH = 500;

/** Bounces by the previous implementer run. The four counts sum to the total. */
export interface BounceByCodeChange {
  afterChanged: number;
  afterUnchanged: number;
  afterUnknown: number;
  noImplementerRun: number;
}

/** The breakdown shown next to a bounce total. */
export interface CodeChangeBreakdown {
  bounces: BounceByCodeChange;
  /** Implementer runs in the window that ended with zero changes. */
  unchangedRuns: number;
}

/** One implementer execution row. */
export interface ImplementerRun {
  id: number;
  taskId: number;
  createdAt: Date;
  artifacts: string | null;
  executionTimeMs: number | null;
}

/** A bounce as the attribution needs it. */
export interface BounceRef {
  taskId?: number | null;
  createdAt: Date;
}

/** Display names, shared by every place the breakdown is rendered. */
export const CODE_CHANGE_LABELS = {
  afterChanged: 'コードを変えた回の後',
  afterUnchanged: '変えずに終わった回の後',
  afterUnknown: '不明',
  noImplementerRun: '実装の実行なし',
  unchangedRuns: '変更0件で終わった実装の実行',
} as const;

const GROUP_OF = {
  changed: 'afterChanged',
  unchanged: 'afterUnchanged',
  unknown: 'afterUnknown',
} as const;

const isLater = (a: ImplementerRun, b: ImplementerRun) => {
  const diff = a.createdAt.getTime() - b.createdAt.getTime();
  return diff > 0 || (diff === 0 && a.id > b.id);
};

/**
 * Attribute each bounce to the latest run of its task that started at or before
 * it, and count the zero-change runs inside the window.
 *
 * @param bounces - Bounces of one window / 1つの窓の差し戻し
 * @param runs - Implementer runs, including ones older than the window / 実装の実行
 * @param inWindow - The caller's window, applied to the runs only / 呼び出し側の窓
 * @returns The breakdown / 内訳
 */
export function summarizeCodeChange(
  bounces: readonly BounceRef[],
  runs: readonly ImplementerRun[],
  inWindow: (at: Date) => boolean,
): CodeChangeBreakdown {
  const byTask = new Map<number, ImplementerRun[]>();
  for (const run of runs) {
    const list = byTask.get(run.taskId);
    if (list) list.push(run);
    else byTask.set(run.taskId, [run]);
  }

  const counts: BounceByCodeChange = {
    afterChanged: 0,
    afterUnchanged: 0,
    afterUnknown: 0,
    noImplementerRun: 0,
  };
  for (const bounce of bounces) {
    let previous: ImplementerRun | undefined;
    for (const run of byTask.get(bounce.taskId ?? NaN) ?? []) {
      if (run.createdAt.getTime() > bounce.createdAt.getTime()) continue;
      if (!previous || isLater(run, previous)) previous = run;
    }
    counts[previous ? GROUP_OF[readCodeChange(previous).kind] : 'noImplementerRun']++;
  }

  const unchangedRuns = runs.filter(
    (run) => inWindow(run.createdAt) && readCodeChange(run).kind === 'unchanged',
  ).length;
  return { bounces: counts, unchangedRuns };
}

/**
 * Read the implementer runs a breakdown needs: every run since `since`, plus
 * the older runs of the bounced tasks (no lower bound — a run before the window
 * is still the previous run).
 *
 * @param db - Prisma client / DBクライアント
 * @param query.taskIds - Tasks that have bounces / 差し戻しがあるタスク
 * @param query.since - Start of the oldest window / 最も古い窓の開始
 * @returns Runs, each once / 実装の実行
 * @throws When a read fails / 読み取りに失敗した場合
 */
export async function loadImplementerRuns(
  db: Pick<PrismaClient, 'agentExecution'>,
  query: { taskIds: readonly number[]; since: Date },
): Promise<ImplementerRun[]> {
  const read = async (createdAt: { gte: Date } | { lt: Date }, taskIds?: number[]) => {
    const scope = taskIds
      ? await taskExecutionFilter(db, taskIds, { mode: IMPLEMENTER_MODE })
      : { session: { mode: IMPLEMENTER_MODE } };
    if (!scope) return [];
    // No `take`: a cap would turn old runs into "no implementer run".
    const rows = await db.agentExecution.findMany({
      where: { ...NOT_REVIEW_COST_ROW, createdAt, ...scope },
      select: {
        id: true,
        createdAt: true,
        artifacts: true,
        executionTimeMs: true,
        session: { select: { config: { select: { taskId: true } } } },
      },
    });
    return rows.map(({ session, ...row }) => ({ ...row, taskId: session.config.taskId }));
  };

  const runs: ImplementerRun[] = await read({ gte: query.since });
  const taskIds = [...new Set(query.taskIds)];
  for (let i = 0; i < taskIds.length; i += TASK_ID_BATCH) {
    runs.push(...(await read({ lt: query.since }, taskIds.slice(i, i + TASK_ID_BATCH))));
  }
  return runs;
}

/**
 * The breakdown as one line of an answer.
 *
 * @param b - Breakdown / 内訳
 * @returns Group counts and the zero-change run count / 1行の表示
 */
export function formatCodeChangeLine(b: CodeChangeBreakdown): string {
  const groups = (Object.keys(b.bounces) as Array<keyof BounceByCodeChange>)
    .map((key) => `${CODE_CHANGE_LABELS[key]} ${b.bounces[key]}件`)
    .join('、');
  return `${groups}／${CODE_CHANGE_LABELS.unchangedRuns} ${b.unchangedRuns}件`;
}
