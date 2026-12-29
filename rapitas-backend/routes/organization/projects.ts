/**
 * Projects API Routes
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { projectSchema } from '../../schemas/project.schema';
import { ValidationError } from '../../middleware/error-handler';
import { isValidEntityId } from '../../utils/common/id-validation';
import { releaseThemesFromGoal } from '../../services/task/task-theme-goal';

export const projectsRoutes = new Elysia({ prefix: '/projects' })
  // Get all projects
  .get('/', async () => {
    return await prisma.project.findMany({
      include: {
        _count: {
          select: { tasks: true, milestones: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  })

  // Get project by ID
  .get('/:id', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('無効なIDです');
    }
    const id = Number(params.id);

    return await prisma.project.findUnique({
      where: { id },
      include: {
        milestones: {
          orderBy: { createdAt: 'asc' },
          include: {
            _count: { select: { tasks: true } },
          },
        },
        tasks: {
          where: { parentId: null },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
  })

  // Create project
  .post(
    '/',
    async (context) => {
      const { body } = context;
      const { name, description, color, icon } = body as {
        name: string;
        description?: string;
        color?: string;
        icon?: string;
      };
      return await prisma.project.create({
        data: {
          name,
          ...(description && { description }),
          ...(color && { color }),
          ...(icon && { icon }),
        },
      });
    },
    {
      body: projectSchema.create,
    },
  )

  // Update project
  .patch(
    '/:id',
    async (context) => {
      const { params, body } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('無効なIDです');
      }
      const id = Number(params.id);

      const { name, description, color, icon } = body as {
        name?: string;
        description?: string;
        color?: string;
        icon?: string;
      };
      return await prisma.project.update({
        where: { id },
        data: {
          ...(name && { name }),
          ...(description !== undefined && { description }),
          ...(color && { color }),
          ...(icon !== undefined && { icon }),
        },
      });
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        name: t.Optional(t.String({ maxLength: 200 })),
        description: t.Optional(t.String({ maxLength: 5000 })),
        color: t.Optional(t.String({ maxLength: 200 })),
        icon: t.Optional(t.String({ maxLength: 200 })),
      }),
    },
  )

  // Delete project
  .delete(
    '/:id',
    async (context) => {
      const { params } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('無効なIDです');
      }
      const id = Number(params.id);

      return await prisma.$transaction(async (tx) => {
        const deleted = await tx.project.delete({ where: { id } });
        await releaseThemesFromGoal(tx, id);
        return deleted;
      });
    },
    {
      params: t.Object({ id: t.String() }),
    },
  );
