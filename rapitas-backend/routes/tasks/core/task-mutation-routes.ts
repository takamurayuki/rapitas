/**
 * task-mutation-routes
 *
 * Single-task writes: create, update, retry and delete.
 * Mounted under `/tasks` by tasks.ts; business logic is delegated to services.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../../config/database';
import { AppError, ValidationError } from '../../../middleware/error-handler';
// NOTE(#1349): every id guard in the task CRUD routes (under core/) uses
// isValidEntityId rather than parseInt + isNaN. parseInt stops at the first
// character it cannot read, so a path segment naming one row operated on
// another — reproduced live before the fix: DELETE /tasks/1473abc answered
// {"id":1473,"trashId":986} and row 1473 was gone. Restoring from trash
// returned it as id 1474, so anything holding the old id
// (KnowledgeEntry.taskId is not a foreign key) was left dangling.
import { isValidEntityId } from '../../../utils/common/id-validation';
import { humanSourceLabel } from '../../../utils/common/human-source';
import { createLogger } from '../../../config/logger';
import { deleteTaskWithTrash } from '../../../services/task/task-deletion';
import { createTask, updateTask } from '../../../services/task/task-service';
import { resolveTaskGoalLink } from '../../../services/task/task-goal-link';
import { buildFilingReport } from '../../../services/task/task-filing-gaps';
import { buildFilingIssues } from '../../../services/task/task-filing-issues';
import { recordTaskFiling } from '../../../services/task/task-filing-origin';
import { warnIfSubtaskCreatedDuringDisabledSplit } from '../../../services/workflow/subtask-split-guard';
import { TASK_NOT_FOUND, INVALID_ID } from '../../../utils/common/error-messages';
import { retryTask } from '../task-retry-handler';
import { CREATE_SPEC_FIELDS, UPDATE_SPEC_FIELDS } from '../task-spec-body';

const logger = createLogger('tasks');

/** Human sources of the task writes and the label PATCH /tasks/:id records for each. */
// NOTE: Renamed from PATCH_HUMAN_SOURCES; POST reads it too, to leave a
// person's response unchanged.
const HUMAN_SOURCES: Record<string, string> = {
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

/** Task create, update, retry and delete routes. */
export const taskMutationRoutes = new Elysia()
  // Create task
  .post(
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
  )

  // Update task
  .patch(
    '/:id',
    async (context) => {
      const { params, body, headers } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError(INVALID_ID);
      }
      const taskId = Number(params.id);
      // NOTE: Recorded with an autoRunExcluded change, so the marks show whether a person
      // or an agent changed the flag.
      const humanSource = humanSourceLabel(headers?.['x-rapitas-source'], HUMAN_SOURCES);
      const { originTaskId, ...input } = body;
      const link = await resolveTaskGoalLink(prisma, input, taskId);
      const updated = await updateTask(
        prisma,
        taskId,
        { ...input, ...link } as Parameters<typeof updateTask>[2],
        { humanSource },
      );
      await recordTaskFiling(originTaskId, taskId);
      return updated;
    },
    {
      // NOTE: Length caps on free-text fields prevent an unbounded-payload DoS
      // (e.g. a multi-MB `description`) from reaching the DB layer. Mirrors the
      // field whitelist in UpdateTaskInput (task-mutations.ts); all optional.
      body: t.Object(
        {
          title: t.Optional(t.String({ maxLength: 500 })),
          description: t.Optional(t.String({ maxLength: 20000 })),
          themeId: t.Optional(t.Number()),
          status: t.Optional(t.String({ maxLength: 100 })),
          priority: t.Optional(t.String({ maxLength: 100 })),
          labels: t.Optional(t.String({ maxLength: 2000 })),
          labelIds: t.Optional(t.Array(t.Number())),
          estimatedHours: t.Optional(t.Nullable(t.Number())),
          actualHours: t.Optional(t.Nullable(t.Number())),
          dueDate: t.Optional(t.Nullable(t.String({ maxLength: 100 }))),
          startedAt: t.Optional(t.Nullable(t.String({ maxLength: 100 }))),
          subject: t.Optional(t.String({ maxLength: 500 })),
          projectId: t.Optional(t.Number()),
          milestoneId: t.Optional(t.Number()),
          autoApprovePlan: t.Optional(t.Boolean()),
          ...UPDATE_SPEC_FIELDS,
          expectedCriteriaRevision: t.Optional(t.String({ maxLength: 128 })),
          isProtected: t.Optional(t.Boolean()),
          autoRunExcluded: t.Optional(t.Boolean()),
          originTaskId: t.Optional(t.Number()),
        },
        // NOTE: additionalProperties left permissive (not false) — updateTask()
        // already destructures only the whitelisted fields above and silently
        // drops the rest, and unlike execute-route's body this one has many
        // long-tail callers; hard-rejecting unknown fields risked breaking a
        // caller that (harmlessly) sends an extra field.
        { additionalProperties: true },
      ),
    },
  )

  // Retry a task that auto-run parked as blocked (or that failed): return it to
  // 'todo' so the next selection picks it up. Without this the only recovery
  // path was manually editing the status — blocked tasks just accumulated.
  .post('/:id/retry', async (context) => {
    const { params, set, headers } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError(INVALID_ID);
    }
    const id = Number(params.id);
    const retryRequestId = headers['idempotency-key']?.trim() || crypto.randomUUID();
    set.headers['x-retry-request-id'] = retryRequestId;
    const updated = await retryTask(id, (code) => void (set.status = code), retryRequestId);
    return updated ?? { error: TASK_NOT_FOUND };
  })

  // Delete task
  .delete(
    '/:id',
    async (context) => {
      const { params, set } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError(INVALID_ID);
      }
      const id = Number(params.id);

      // The protected-task guard, the worktree cleanup and the trash copy all
      // live in deleteTaskWithTrash now. This route used to BE the choke point
      // for every manual delete; ラピ added a caller that is not an HTTP
      // request, and one guard in two places is a guard that drifts.
      const result = await deleteTaskWithTrash(id, 'user');

      if (result.outcome === 'protected') {
        set.status = 409;
        return { error: '保護されたタスクは削除できません' };
      }
      if (result.outcome === 'not_found') {
        set.status = 404;
        return { error: TASK_NOT_FOUND };
      }

      return { id, trashId: result.trashId };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  );
