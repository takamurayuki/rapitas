/**
 * task-query-routes
 *
 * Task list (full and incremental) and task detail reads.
 * Mounted under `/tasks` by tasks.ts; does not modify tasks.
 */
import { Elysia } from 'elysia';
import { prisma } from '../../../config/database';
import { NotFoundError, ValidationError } from '../../../middleware/error-handler';
import { isValidEntityId } from '../../../utils/common/id-validation';
import { createLogger } from '../../../config/logger';
import { attachBlockedCauses, attachAutoRunCardStatus } from '../../../services/task/task-service';
import { attachCiRepairHold } from '../../../services/task/ci-repair-hold-status';
import { buildTaskSinceConditions } from '../../../services/task/task-since-filter';
import { computeTaskActiveTime } from '../../../services/agent-execution/task-active-time';
import { INVALID_ID } from '../../../utils/common/error-messages';
import { computeCriteriaRevision } from '../../../services/task/task-criteria-revision';

const logger = createLogger('tasks');

/** Task list and detail routes. */
export const taskQueryRoutes = new Elysia()
  // Get all tasks (supports incremental fetch via `since` param)
  .get('/', async (context) => {
    const { query } = context;
    const { projectId, milestoneId, priority, status, themeId, since, dueDateOn } = query as {
      projectId?: string;
      milestoneId?: string;
      priority?: string;
      status?: string;
      themeId?: string;
      since?: string;
      /** Filter to tasks whose dueDate falls on this UTC date (YYYY-MM-DD). */
      dueDateOn?: string;
    };
    const baseWhere = {
      parentId: null,
      ...(projectId && { projectId: parseInt(projectId) }),
      ...(milestoneId && { milestoneId: parseInt(milestoneId) }),
      ...(priority && { priority }),
      ...(status && { status }),
      ...(themeId && { themeId: parseInt(themeId) }),
      ...(dueDateOn && {
        dueDate: {
          // NOTE: No trailing Z — uses local timezone midnight so JST/local dates match
          // what the browser stored (new Date('YYYY-MM-DD') in JS = UTC midnight, but
          // task creation typically stores local midnight; match by local range here).
          gte: new Date(`${dueDateOn}T00:00:00.000`),
          lte: new Date(`${dueDateOn}T23:59:59.999`),
        },
      }),
    };

    // If `since` is provided, return only tasks updated after that timestamp + total count
    if (since) {
      const sinceDate = new Date(since);
      if (isNaN(sinceDate.getTime())) {
        throw new ValidationError('Invalid `since` parameter');
      }

      // NOTE(#1332): Stamped BEFORE the query, and returned as `nextSince` so
      // the client never has to guess the boundary. The client used to advance
      // to its own receive time, which permanently skipped any row updated
      // while the request was in flight — the next fetch asked for changes
      // after a moment that had already passed. Stamping early overlaps
      // instead: a row written during the query may come back twice, and a
      // merge by id is idempotent. Only skipping loses data.
      const stamped = new Date().toISOString();
      const changed = await buildTaskSinceConditions(prisma, sinceDate);
      // Advancing past an unread queue would drop a hold's removal for good.
      const nextSince = changed.complete ? stamped : sinceDate.toISOString();

      const [updated, totalCount, allIds] = await Promise.all([
        prisma.task.findMany({
          where: { ...baseWhere, OR: changed.conditions },
          include: {
            subtasks: {
              orderBy: { createdAt: 'asc' },
            },
            theme: true,
            project: true,
            milestone: true,
            taskLabels: {
              include: {
                label: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        prisma.task.count({ where: baseWhere }),
        // Get all current task IDs (for deletion detection)
        prisma.task.findMany({
          where: baseWhere,
          select: { id: true },
        }),
      ]);

      await attachBlockedCauses(prisma, updated);
      await attachAutoRunCardStatus(prisma, updated);

      return {
        tasks: updated,
        totalCount,
        activeIds: allIds.map((t) => t.id), // List of currently active task IDs
        since: sinceDate.toISOString(),
        /** The boundary the NEXT incremental fetch must send as `since`. */
        nextSince,
        incremental: true,
      };
    }

    // Full fetch (no `since`) — with pagination
    const page = query.page ? parseInt(query.page as string) : undefined;
    const pageSize = query.limit ? Math.min(parseInt(query.limit as string), 500) : undefined;

    // NOTE(#1336): The cursor for the NEXT fetch, stamped before the query for
    // the same reason as `nextSince` above. It travels as a header because the
    // unpaginated full fetch returns a bare array — putting it in the body
    // would break every reader of `GET /tasks`.
    //
    // This is what seeds the very FIRST boundary, so getting it from the
    // device clock was its own bug, separate from the in-flight race #1332
    // fixed: a client running ahead of the server starts the next fetch in
    // the server's future and skips everything in between. Clock skew is not
    // a millisecond problem — an unsynced machine can be minutes out.
    //
    // The header is listed in `exposeHeaders` in config/cors-options.ts. Without
    // that it is invisible to the frontend (different origin) and this whole
    // mechanism silently does nothing — see the test that pins it.
    context.set.headers['X-Server-Cursor'] = new Date().toISOString();

    const tasks = await prisma.task.findMany({
      where: baseWhere,
      include: {
        subtasks: {
          orderBy: { createdAt: 'asc' },
        },
        theme: true,
        project: true,
        milestone: true,
        taskLabels: {
          include: {
            label: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      ...(pageSize && { take: pageSize }),
      ...(page && pageSize && { skip: (page - 1) * pageSize }),
    });

    await attachBlockedCauses(prisma, tasks);
    await attachAutoRunCardStatus(prisma, tasks);

    if (page && pageSize) {
      const totalCount = await prisma.task.count({ where: baseWhere });
      return {
        tasks,
        totalCount,
        page,
        pageSize,
        totalPages: Math.ceil(totalCount / pageSize),
      };
    }

    return tasks;
  })

  // Get task by ID
  .get('/:id', async (context) => {
    const { params } = context;
    // NOTE(#1335 review): `isValidEntityId`, not `parseInt` + isNaN. parseInt
    // stops at the first unreadable character, so `/tasks/5abc`, `/tasks/5e2`
    // and `/tasks/5.9` all fetched row 5 while appearing to name something
    // else. Shared with batch-v2 and db-helpers' parseId.
    if (!isValidEntityId(params.id)) {
      throw new ValidationError(INVALID_ID);
    }
    const id = Number(params.id);

    const task = await prisma.task.findUnique({
      where: { id },
      include: {
        subtasks: {
          orderBy: { createdAt: 'asc' },
        },
        theme: true,
        project: true,
        milestone: true,
        taskLabels: {
          include: {
            label: true,
          },
        },
      },
    });
    // NOTE(#1335): a missing task is a 404, not a 200 with an empty body.
    // Returning `null` here meant a caller that checked only the status
    // concluded the row existed — and `GET /tasks/<deleted id>` answering 200
    // is exactly the shape that makes "is it gone?" unanswerable without
    // parsing. The status is part of the answer.
    if (!task) throw new NotFoundError(`Task ${id} not found`);
    await attachCiRepairHold(prisma, [task]);
    // What PATCH needs as expectedCriteriaRevision to edit the spec (#1555).
    const criteriaRevision = computeCriteriaRevision(task);

    // Cumulative active time / current-cycle wall-clock / per-role breakdown
    // (task #560). Additive fields only — existing consumers are unaffected.
    // Best-effort: an aggregation failure must never break the task detail.
    try {
      const timing = await computeTaskActiveTime(prisma, id);
      return { ...task, criteriaRevision, ...timing };
    } catch (error) {
      logger.warn({ err: error, taskId: id }, '[tasks] active-time aggregation failed');
      return { ...task, criteriaRevision };
    }
  });
