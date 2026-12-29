/**
 * Milestones API Routes
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { milestoneSchema } from '../../schemas/milestone.schema';
import { ConflictError, NotFoundError, ValidationError } from '../../middleware/error-handler';
import { isValidEntityId } from '../../utils/common/id-validation';
import {
  MAX_CRITERIA,
  MAX_CRITERION_LENGTH,
  normalizeCriteria,
} from '../../services/assistant/criteria-text';
import { milestoneReopenedEvent, toMilestoneView } from '../../services/goals';

/**
 * Validates the criteria sent on create. Unlike normalizeCriteria it refuses
 * instead of dropping, so what gets stored is exactly what the caller sent.
 *
 * @param raw - Unvalidated body value / 未検証のリクエスト値
 * @returns The same array, or undefined when omitted / 受け取った配列。省略時は undefined
 * @throws {ValidationError} When the value could not be shown back as sent / 不正な値の場合
 */
function parseCreateCriteria(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ValidationError('acceptanceCriteria は文字列の配列で指定してください');
  }
  if (raw.length > MAX_CRITERIA) {
    throw new ValidationError(`acceptanceCriteria は${MAX_CRITERIA}件以内で指定してください`);
  }
  if (!raw.every((item): item is string => typeof item === 'string')) {
    throw new ValidationError('acceptanceCriteria に文字列でない要素があります');
  }
  if (raw.some((item) => item.trim() === '')) {
    throw new ValidationError('acceptanceCriteria に空文字または空白だけの要素があります');
  }
  if (raw.some((item) => item.length > MAX_CRITERION_LENGTH)) {
    throw new ValidationError(
      `acceptanceCriteria の各要素は${MAX_CRITERION_LENGTH}文字以内で指定してください`,
    );
  }
  return raw;
}

export const milestonesRoutes = new Elysia({ prefix: '/milestones' })
  // Get all milestones
  .get('/', async (context) => {
    const { query } = context;
    const { projectId } = query as { projectId?: string };
    return await prisma.milestone.findMany({
      where: projectId ? { projectId: parseInt(projectId) } : undefined,
      include: {
        project: true,
        _count: { select: { tasks: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  })

  // Get milestone by ID
  .get('/:id', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('無効なIDです');
    }
    const id = Number(params.id);

    return await prisma.milestone.findUnique({
      where: { id },
      include: {
        project: true,
        tasks: {
          where: { parentId: null },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  })

  // Create milestone
  .post(
    '/',
    async (context) => {
      const { body } = context;
      const { name, description, dueDate, projectId, acceptanceCriteria } = body as {
        name: string;
        projectId: number;
        description?: string;
        dueDate?: string;
        acceptanceCriteria?: unknown;
      };
      const criteria = parseCreateCriteria(acceptanceCriteria);
      return await prisma.milestone.create({
        data: {
          name,
          projectId,
          ...(description && { description }),
          ...(dueDate && { dueDate: new Date(dueDate) }),
          ...(criteria !== undefined && { acceptanceCriteria: JSON.stringify(criteria) }),
        },
        include: {
          project: true,
        },
      });
    },
    {
      body: milestoneSchema.create,
    },
  )

  // Update milestone
  .patch(
    '/:id',
    async (context) => {
      const { params, body } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('無効なIDです');
      }
      const id = Number(params.id);

      const { name, description, dueDate, acceptanceCriteria, status, sortOrder } = body;
      // Needed for the reached-lock below and to notice reached → open.
      const current =
        acceptanceCriteria !== undefined || status === 'open'
          ? await prisma.milestone.findUnique({ where: { id } })
          : null;
      if (acceptanceCriteria !== undefined) {
        // NOTE: A reached milestone's criteria are what the person confirmed
        // against; editing them would silently change what was agreed. Reopen
        // (POST /milestones/:id/reopen) first.
        if (!current) throw new NotFoundError('節目が見つかりません');
        if (current.status === 'reached') {
          throw new ConflictError(
            '達成済みの節目の達成条件は変更できません。先に達成を取り消してください',
            'milestone_reached_locked',
          );
        }
      }
      const update = prisma.milestone.update({
        where: { id },
        data: {
          ...(name && { name }),
          ...(description !== undefined && { description }),
          ...(dueDate !== undefined && {
            dueDate: dueDate ? new Date(dueDate) : null,
          }),
          ...(acceptanceCriteria !== undefined && {
            acceptanceCriteria: JSON.stringify(normalizeCriteria(acceptanceCriteria)),
          }),
          ...(status !== undefined && { status }),
          ...(sortOrder !== undefined && { sortOrder }),
        },
      });
      // NOTE: reached → open through status is the second way to undo a reach
      // (besides /reopen); record it too or outcome quality undercounts cancellations.
      if (status === 'open' && current?.status === 'reached') {
        const [updated] = await prisma.$transaction([
          update,
          prisma.timelineEvent.create({ data: milestoneReopenedEvent(current) }),
        ]);
        return toMilestoneView(updated);
      }
      return toMilestoneView(await update);
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        name: t.Optional(t.String({ maxLength: 200 })),
        description: t.Optional(t.String({ maxLength: 5000 })),
        dueDate: t.Optional(t.Nullable(t.String({ maxLength: 40 }))),
        acceptanceCriteria: t.Optional(t.Array(t.String({ maxLength: 500 }), { maxItems: 10 })),
        // `reached` is deliberately absent: only /milestones/:id/confirm sets it.
        status: t.Optional(t.Union([t.Literal('open'), t.Literal('paused')])),
        sortOrder: t.Optional(t.Integer({ minimum: 0, maximum: 100000 })),
      }),
    },
  )

  // Delete milestone
  .delete(
    '/:id',
    async (context) => {
      const { params } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('無効なIDです');
      }
      const id = Number(params.id);

      return await prisma.milestone.delete({
        where: { id },
      });
    },
    {
      params: t.Object({ id: t.String() }),
    },
  );
