/**
 * task-mutation-routes
 *
 * Single-task writes: create, update, retry and delete.
 * Mounted under `/tasks` by tasks.ts; business logic is delegated to services.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../../config/database';
import { ValidationError } from '../../../middleware/error-handler';
// NOTE(#1349): every id guard in the task CRUD routes (under core/) uses
// isValidEntityId rather than parseInt + isNaN. parseInt stops at the first
// character it cannot read, so a path segment naming one row operated on
// another — reproduced live before the fix: DELETE /tasks/1473abc answered
// {"id":1473,"trashId":986} and row 1473 was gone. Restoring from trash
// returned it as id 1474, so anything holding the old id
// (KnowledgeEntry.taskId is not a foreign key) was left dangling.
import { isValidEntityId } from '../../../utils/common/id-validation';
import { humanSourceLabel } from '../../../utils/common/human-source';
import { deleteTaskWithTrash } from '../../../services/task/task-deletion';
import { updateTask } from '../../../services/task/task-service';
import { stopCancelledTaskWork } from '../../../services/task/cancelled-task-stop';
import { resolveTaskGoalLink } from '../../../services/task/task-goal-link';
import { recordTaskFiling } from '../../../services/task/task-filing-origin';
import { TASK_NOT_FOUND, INVALID_ID } from '../../../utils/common/error-messages';
import { retryTask } from '../task-retry-handler';
import { UPDATE_SPEC_FIELDS } from '../task-spec-body';
import { HUMAN_SOURCES, taskCreateRoute } from '../task-create-route';

/** Task create, update, retry and delete routes. */
export const taskMutationRoutes = new Elysia()
  // Create task
  .use(taskCreateRoute)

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
      // NOTE: After the save, so a refused update stops nothing. A failed stop is an error to the
      // caller: the task stays cancelled and the same PATCH retries the stop (task 2303).
      if (input.status === 'cancelled') await stopCancelledTaskWork(prisma, taskId);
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
