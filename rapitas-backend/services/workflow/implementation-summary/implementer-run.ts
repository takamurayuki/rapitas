/**
 * implementer-run
 *
 * Whether an implementer ever ran for a task, and when. Read-only; not
 * responsible for judging whether that run succeeded.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
import { taskExecutionFilter } from '../auto-run/task-execution-sessions';

const IMPLEMENTER_MODE = 'workflow-implementer';
const IMPLEMENTER_CAUSE = 'phase_completed:implementer';

/** Time span of one implementer execution. / 実装の実行1回の時間帯 */
export interface RunWindow {
  start: Date;
  end: Date;
}

/** `ran` is null when it could not be decided. / 判定できない場合 ran は null */
export interface ImplementerRuns {
  ran: boolean | null;
  windows: RunWindow[];
}

/** The part of the Prisma client this module reads. */
export type ImplementerRunDb = Pick<
  InstanceType<typeof PrismaClient>,
  'workflowTransition' | 'agentExecution'
>;

/**
 * Judge from the transition record and the execution rows. The transition is
 * not written for failed, interrupted, question-paused or manual runs, so the
 * rows are read as well, whatever their status.
 *
 * @param taskId - Task id. / タスクID
 * @param db - Prisma client. / Prismaクライアント
 * @param isWorkflowDisabled - Whether the task runs without the workflow. / ワークフロー無効の判定
 * @param now - Clock closing a run that has not finished. / 未終了の実行を閉じる時刻
 * @returns Whether it ran, and every run's time span. / 実行有無と時間帯
 * @throws {Error} When the database cannot be read. / DBを読めない場合
 */
export async function readImplementerRuns(
  taskId: number,
  db: ImplementerRunDb,
  isWorkflowDisabled: (taskId: number) => Promise<boolean>,
  now: () => Date = () => new Date(),
): Promise<ImplementerRuns> {
  const [transition, rows] = await Promise.all([
    db.workflowTransition.findFirst({
      where: { taskId, cause: IMPLEMENTER_CAUSE },
      select: { id: true },
    }),
    // Session ids first: the relation filter scanned AgentExecution on SQLite.
    taskExecutionFilter(db, taskId).then((ofTask) =>
      ofTask
        ? db.agentExecution.findMany({
            where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
            orderBy: { createdAt: 'asc' },
            select: {
              startedAt: true,
              completedAt: true,
              createdAt: true,
              session: { select: { mode: true } },
            },
          })
        : [],
    ),
  ]);

  // Without the workflow one agent implements, whatever its session is called;
  // a session tagged with another role (researcher, ...) is still not counted.
  const untagged = rows.filter((r) => !r.session.mode?.startsWith('workflow-'));
  let disabled: boolean | null = false;
  if (untagged.length > 0) {
    disabled = await isWorkflowDisabled(taskId).catch(() => null);
  }
  const runs = rows.filter(
    (r) => r.session.mode === IMPLEMENTER_MODE || (disabled === true && untagged.includes(r)),
  );
  const ran = transition !== null || runs.length > 0 ? true : disabled === null ? null : false;

  return {
    ran,
    windows: runs.map((r) => ({
      start: r.startedAt ?? r.createdAt,
      end: r.completedAt ?? now(),
    })),
  };
}
