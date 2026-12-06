/**
 * Categories API Routes
 * Handles category CRUD operations (top-level classification above themes)
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { categorySchema } from '../../schemas/category.schema';
import { NotFoundError, ValidationError } from '../../middleware/error-handler';
import { isValidEntityId } from '../../utils/common/id-validation';
import { deleteCategoryWithNotes } from '../../services/notes/placement/category-delete';

// Default category definitions
const DEFAULT_CATEGORIES = [
  {
    name: '開発',
    description: '開発プロジェクトに関するテーマ',
    color: '#3B82F6',
    icon: 'Code',
    mode: 'development',
    sortOrder: 0,
  },
  {
    name: '学習',
    description: '学習に関するテーマ',
    color: '#10B981',
    icon: 'BookOpen',
    mode: 'learning',
    sortOrder: 1,
  },
];

export const categoriesRoutes = new Elysia({ prefix: '/categories' })
  // Seed default categories on first run only - also cleans up duplicates and
  // backfills fields on default categories that still exist.
  .post('/seed-defaults', async () => {
    // NOTE: Only an empty table is seeded. The desktop calls this on every
    // categories/themes page load, so creating "missing" defaults whenever one
    // was absent resurrected 開発/学習 right after the user deleted them.
    const isFirstRun = (await prisma.category.count()) === 0;
    const results = [];
    for (const def of DEFAULT_CATEGORIES) {
      // Find all categories with this name
      const allMatches = await prisma.category.findMany({
        where: { name: def.name },
        orderBy: { id: 'asc' },
        include: { _count: { select: { themes: true } } },
      });

      if (allMatches.length === 0) {
        if (!isFirstRun) continue;
        const created = await prisma.category.create({
          data: { ...def, isDefault: true },
          include: { _count: { select: { themes: true } } },
        });
        results.push(created);
      } else {
        // Keep the first one, delete duplicates
        const [keep, ...duplicates] = allMatches;
        for (const dup of duplicates) {
          // Reassign any themes from duplicate to the kept category
          await prisma.theme.updateMany({
            where: { categoryId: dup.id },
            data: { categoryId: keep.id },
          });
          await prisma.category.delete({ where: { id: dup.id } });
        }
        // Backfill missing/legacy fields on existing default categories so that
        // categories created before icon/description/etc. were seeded still
        // surface the proper defaults. User-customized values are preserved:
        // only null/empty fields and the Prisma color default are overwritten.
        const updateData: Record<string, unknown> = {};
        if (!keep.icon) updateData.icon = def.icon;
        if (!keep.description) updateData.description = def.description;
        // NOTE: '#6366F1' is the Prisma schema default — treat it as "unset"
        // so that legacy rows pick up the brand color from DEFAULT_CATEGORIES.
        if (!keep.color || keep.color === '#6366F1') updateData.color = def.color;
        if (keep.sortOrder === 0 && def.sortOrder !== 0) updateData.sortOrder = def.sortOrder;
        if (!keep.isDefault) updateData.isDefault = true;
        if (keep.mode !== def.mode) updateData.mode = def.mode;

        if (Object.keys(updateData).length > 0) {
          const updated = await prisma.category.update({
            where: { id: keep.id },
            data: updateData,
            include: { _count: { select: { themes: true } } },
          });
          results.push(updated);
        } else {
          results.push(keep);
        }
      }
    }
    // Auto-assign development themes without a category to the "Development"
    // category — only while it exists; a deleted 開発 leaves them uncategorized.
    const devCategory = results.find((c) => c.name === '開発');
    if (devCategory) {
      await prisma.theme.updateMany({
        where: { isDevelopment: true, categoryId: null },
        data: { categoryId: devCategory.id },
      });
    }

    return results;
  })

  // Get default category ID from settings
  .get('/default-category', async () => {
    const settings = await prisma.userSettings.findFirst();
    if (!settings?.defaultCategoryId) {
      return { defaultCategoryId: null };
    }
    const category = await prisma.category.findUnique({
      where: { id: settings.defaultCategoryId },
    });
    if (!category) {
      return { defaultCategoryId: null };
    }
    return { defaultCategoryId: settings.defaultCategoryId, category };
  })

  // Get all categories with theme counts
  .get('/', async () => {
    return await prisma.category.findMany({
      include: {
        _count: {
          select: { themes: true },
        },
        themes: {
          select: {
            id: true,
            name: true,
            color: true,
            icon: true,
            isDefault: true,
            _count: {
              select: { tasks: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  })

  // Get category by ID
  .get('/:id', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('Invalid ID');
    }
    const id = Number(params.id);

    const category = await prisma.category.findUnique({
      where: { id },
      include: {
        themes: {
          include: {
            _count: {
              select: { tasks: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!category) {
      throw new NotFoundError('Category not found');
    }

    return category;
  })

  // Create category
  .post(
    '/',
    async (context) => {
      const { body } = context;
      const { name, description, color, icon, mode, sortOrder } = body as {
        name: string;
        description?: string;
        color?: string;
        icon?: string;
        mode?: string;
        sortOrder?: number;
      };

      return await prisma.category.create({
        data: {
          name,
          ...(description && { description }),
          ...(color && { color }),
          ...(icon && { icon }),
          ...(mode && { mode }),
          ...(sortOrder !== undefined && { sortOrder }),
        },
        include: {
          _count: {
            select: { themes: true },
          },
        },
      });
    },
    {
      body: categorySchema.create,
    },
  )

  // Update category
  .patch(
    '/:id',
    async (context) => {
      const { params, body } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('Invalid ID');
      }
      const id = Number(params.id);

      const existing = await prisma.category.findUnique({ where: { id } });
      if (!existing) {
        throw new NotFoundError('Category not found');
      }

      const { name, description, color, icon, mode, sortOrder } = body as {
        name?: string;
        description?: string;
        color?: string;
        icon?: string;
        mode?: string;
        sortOrder?: number;
      };

      const updateData: Record<string, unknown> = {};
      if (name !== undefined) updateData.name = name;
      if (description !== undefined) updateData.description = description;
      if (color !== undefined) updateData.color = color;
      if (icon !== undefined) updateData.icon = icon;
      if (mode !== undefined) updateData.mode = mode;
      if (sortOrder !== undefined) updateData.sortOrder = sortOrder;

      return await prisma.category.update({
        where: { id },
        data: updateData,
        include: {
          _count: {
            select: { themes: true },
          },
        },
      });
    },
    {
      body: categorySchema.update,
    },
  )

  // Delete category. Default categories are deletable too: seed-defaults no
  // longer re-creates them, and themes/labels survive via onDelete: SetNull.
  .delete(
    '/:id',
    async (context) => {
      const { params } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('Invalid ID');
      }
      const id = Number(params.id);

      const category = await prisma.category.findUnique({ where: { id } });
      if (!category) {
        throw new NotFoundError('Category not found');
      }

      // NOTE: one transaction that moves the category's notes to 未分類 with
      // organizeExempt before deleting it (nav78 §3.2). The FK's SetNull alone
      // left no chance to mark them for the folder organizer.
      await deleteCategoryWithNotes(
        prisma,
        category as { id: number; workspaceId?: number | null },
      );
      // defaultCategoryId is a plain Int (no FK), so clear it here rather than
      // leave the task list's initial selection pointing at a deleted row.
      await prisma.userSettings.updateMany({
        where: { defaultCategoryId: id },
        data: { defaultCategoryId: null },
      });
      return category;
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )

  // Set default category (for task list initial selection)
  .patch('/:id/set-default', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('Invalid ID');
    }
    const id = Number(params.id);

    const category = await prisma.category.findUnique({ where: { id } });
    if (!category) {
      throw new NotFoundError('Category not found');
    }

    // Update UserSettings.defaultCategoryId
    const settings = await prisma.userSettings.findFirst();
    if (!settings) {
      await prisma.userSettings.create({
        data: { defaultCategoryId: id },
      });
    } else {
      await prisma.userSettings.update({
        where: { id: settings.id },
        data: { defaultCategoryId: id },
      });
    }

    return {
      ...category,
      isDefaultCategory: true,
    };
  })

  // Reorder categories
  .patch(
    '/reorder',
    async (context) => {
      const { orders } = context.body as { orders: Array<{ id: number; sortOrder: number }> };

      await Promise.all(
        orders.map(({ id, sortOrder }) =>
          prisma.category.update({
            where: { id },
            data: { sortOrder },
          }),
        ),
      );

      return { success: true };
    },
    {
      body: t.Object({
        orders: t.Array(
          t.Object({
            id: t.Number(),
            sortOrder: t.Number(),
          }),
        ),
      }),
    },
  );
