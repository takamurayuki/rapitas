/**
 * task-create-route
 *
 * `POST /` of the task routes: body schema, goal/milestone agreement, creation
 * and filing records. Mounted by task-mutation-routes, and called internally by
 * the batch API so both entrances follow the same rules (task 2230).
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { AppError } from '../../middleware/error-handler';
import { humanSourceLabel } from '../../utils/common/human-source';
import { createLogger } from '../../config/logger';
import { createTask } from '../../services/task/task-service';
import { resolveTaskGoalLink } from '../../services/task/task-goal-link';
import { buildFilingReport } from '../../services/task/task-filing-gaps';
import { buildFilingIssues } from '../../services/task/task-filing-issues';
import { recordTaskFiling } from '../../services/task/task-filing-origin';
import { warnIfSubtaskCreatedDuringDisabledSplit } from '../../services/workflow/subtask-split-guard';
import { CREATE_SPEC_FIELDS } from './task-spec-body';

const logger = createLogger('tasks');

/** Human sources of the task writes and the label PATCH /tasks/:id records for each. */
// NOTE: Renamed from PATCH_HUMAN_SOURCES; POST reads it too, to leave a
// person's response unchanged.
export const HUMAN_SOURCES: Record<string, string> = {
  ui: 'ユーザー操作',
  operator: 'オペレーター代理',
};

/**
 * The created task with its writing findings; the task alone when the
 * inspection throws, with the failure logged.
 *
 * @param created - The created task / 作成されたタスク
 * @returns The task, with `filingIssues` when the inspection ran / 点検結果つきのタスク
 */
function withFilingIssues<T extends Parameters<typeof buildFilingIssues>[0]>(created: T): T {
  try {
    return { ...created, filingIssues: buildFilingIssues(created) };
  } catch (err) {
    logger.warn({ err, taskId: created.id }, '[tasks] Filing inspection failed — task kept');
    return created;
  }
}

/** The task create route. */
export const taskCreateRoute = new Elysia().post(
  '/',
  async (context) => {
    const { body, headers } = context;
    try {
      // NOTE: originTaskId is not a task column; it is recorded separately (task 2120).
      const { originTaskId, ...input } = body;
      const link = await resolveTaskGoalLink(prisma, input);
      const created = await createTask(prisma, { ...input, ...link } as Parameters<
        typeof createTask
      >[1]);
      if (created) await recordTaskFiling(originTaskId, created.id);
      // Detection net for the disabled subtask-split chain (task 545) —
      // fire-and-forget so the guard can never delay or fail the creation.
      if (created?.parentId) {
        void warnIfSubtaskCreatedDuringDisabledSplit(created).catch(() => {});
      }
      // NOTE: Only an agent's own top-level filing is told what is missing
      // (task 2119): every source but ui/operator counts as an agent.
      const human = humanSourceLabel(headers?.['x-rapitas-source'], HUMAN_SOURCES);
      if (!created) return created;
      // NOTE: filingIssues goes to every source and subtask (task 2183); only the
      // inspection's own failure may drop it — advice never fails a filing.
      const withIssues = withFilingIssues(created);
      if (created.parentId || human) return withIssues;
      return { ...withIssues, ...buildFilingReport(created) };
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof Error && error.message.includes('見つかりません')) {
        throw new AppError(400, error.message);
      }
      logger.error({ err: error }, '[tasks] Failed to create task');
      throw new AppError(500, 'タスクの作成に失敗しました');
    }
  },
  {
    body: t.Object({
      title: t.String({ minLength: 1 }),
      description: t.Optional(t.String()),
      status: t.Optional(t.String()),
      priority: t.Optional(t.String()),
      labels: t.Optional(t.Array(t.String())),
      labelIds: t.Optional(t.Array(t.Number())),
      estimatedHours: t.Optional(t.Number()),
      dueDate: t.Optional(t.String()),
      subject: t.Optional(t.String()),
      parentId: t.Optional(t.Number()),
      projectId: t.Optional(t.Number()),
      milestoneId: t.Optional(t.Number()),
      themeId: t.Optional(t.Number()),
      isDeveloperMode: t.Optional(t.Boolean()),
      isAiTaskAnalysis: t.Optional(t.Boolean()),
      ...CREATE_SPEC_FIELDS,
      searchMissId: t.Optional(t.Number()),
      originTaskId: t.Optional(t.Number()),
    }),
  },
);
