/**
 * Themes API Routes
 * Handles theme CRUD operations and default theme management
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config/database';
import { themeSchema } from '../../schemas/theme.schema';
import { NotFoundError, ValidationError, parseId } from '../../middleware/error-handler';
import { parseRuntimeConfig } from '../../services/agents/verification/runtime-smoke/runtime-config';
import { execFileSync } from 'child_process';
import { themeSetupRoute } from './theme-setup-route';
import { isValidEntityId } from '../../utils/common/id-validation';
import { deleteThemeWithNotes } from '../../services/notes/placement/theme-delete';
import { persistThemeAutoRunPriority } from './theme-auto-run-priority';

/**
 * Validate a runtimeConfigJson value before it's persisted — a broken value
 * would otherwise silently fail later, at preview/verify time, far from
 * where the mistake was made.
 *
 * @param runtimeConfigJson - Raw JSON string from the request body, or undefined/empty to skip. / リクエストの生JSON文字列
 * @throws {ValidationError} When the JSON is malformed or fails shape validation. / 不正な場合
 */
function validateRuntimeConfigJsonOrThrow(runtimeConfigJson: string | null | undefined): void {
  if (!runtimeConfigJson || !runtimeConfigJson.trim()) return; // absent/empty = not opted in (or clearing it)
  const { error } = parseRuntimeConfig(runtimeConfigJson);
  if (error) {
    throw new ValidationError(`runtimeConfigJson が不正です: ${error}`);
  }
}

export const themesRoutes = new Elysia({ prefix: '/themes' })
  // Get all themes
  .get('/', async () => {
    return await prisma.theme.findMany({
      include: {
        _count: {
          select: { tasks: true },
        },
        category: true,
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
  })

  // Get default theme (must be before /:id to avoid route conflict)
  .get('/default/get', async () => {
    return await prisma.theme.findFirst({
      where: { isDefault: true },
      include: { category: true },
    });
  })

  // Get theme by ID
  .get('/:id', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('無効なIDです');
    }
    const id = Number(params.id);

    const theme = await prisma.theme.findUnique({
      where: { id },
      include: {
        category: true,
        tasks: {
          where: { parentId: null },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!theme) {
      throw new NotFoundError('テーマが見つかりません');
    }

    return theme;
  })

  // Create theme (categoryId is required)
  .post(
    '/',
    async (context) => {
      const { body } = context;
      const {
        name,
        description,
        color,
        icon,
        isDevelopment,
        repositoryUrl,
        workingDirectory,
        defaultBranch,
        runtimeConfigJson,
        categoryId,
      } = body as {
        name: string;
        description?: string;
        color?: string;
        icon?: string;
        isDevelopment?: boolean;
        repositoryUrl?: string;
        workingDirectory?: string;
        defaultBranch?: string;
        runtimeConfigJson?: string;
        categoryId: number;
      };

      validateRuntimeConfigJsonOrThrow(runtimeConfigJson);

      const created = await prisma.theme.create({
        data: {
          name,
          categoryId,
          ...(description && { description }),
          ...(color && { color }),
          ...(icon && { icon }),
          ...(isDevelopment !== undefined && { isDevelopment }),
          ...(repositoryUrl && { repositoryUrl }),
          ...(workingDirectory && { workingDirectory }),
          ...(defaultBranch && { defaultBranch }),
          ...(runtimeConfigJson && { runtimeConfigJson }),
        },
        include: { category: true },
      });
      return persistThemeAutoRunPriority(created.id, body.autoRunPriority, created);
    },
    {
      body: themeSchema.create,
    },
  )

  // Update theme
  .patch(
    '/:id',
    async (context) => {
      const { params, body } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError('無効なIDです');
      }
      const id = Number(params.id);

      const existingTheme = await prisma.theme.findUnique({ where: { id } });

      if (!existingTheme) {
        throw new NotFoundError('テーマが見つかりません');
      }

      const {
        name,
        description,
        color,
        icon,
        isDevelopment,
        repositoryUrl,
        workingDirectory,
        defaultBranch,
        runtimeConfigJson,
        categoryId,
      } = body as {
        name?: string;
        description?: string;
        color?: string;
        icon?: string;
        isDevelopment?: boolean;
        repositoryUrl?: string;
        workingDirectory?: string;
        defaultBranch?: string;
        runtimeConfigJson?: string | null;
        categoryId?: number | null;
        sortOrder?: number;
      };

      validateRuntimeConfigJsonOrThrow(runtimeConfigJson);

      const updateData: Record<string, unknown> = {};
      if (name !== undefined) updateData.name = name;
      if (description !== undefined) updateData.description = description;
      if (color !== undefined) updateData.color = color;
      if (icon !== undefined) updateData.icon = icon;
      if (isDevelopment !== undefined) updateData.isDevelopment = isDevelopment;
      if (repositoryUrl !== undefined) updateData.repositoryUrl = repositoryUrl;
      if (workingDirectory !== undefined) updateData.workingDirectory = workingDirectory;
      if (defaultBranch !== undefined) updateData.defaultBranch = defaultBranch;
      if (runtimeConfigJson !== undefined) updateData.runtimeConfigJson = runtimeConfigJson;
      if (categoryId !== undefined) updateData.categoryId = categoryId;

      // Auto-link to Development category when isDevelopment is being set to true and no categoryId specified
      if (isDevelopment === true && categoryId === undefined && !existingTheme.categoryId) {
        const devCategory = await prisma.category.findFirst({
          where: { name: '開発', isDefault: true },
        });
        if (devCategory) {
          updateData.categoryId = devCategory.id;
        }
      }

      const updated = await prisma.theme.update({
        where: { id },
        data: updateData,
        include: { category: true },
      });
      return persistThemeAutoRunPriority(id, body.autoRunPriority, updated);
    },
    {
      body: themeSchema.update,
    },
  )

  // Delete theme
  .delete(
    '/:id',
    async (context) => {
      const { params } = context;
      const id = parseId(params.id, 'theme ID');
      // NOTE: notes stage 1 — the theme's notes are re-placed by
      // placementAfterThemeDelete in the same transaction as the delete.
      const deleted = await deleteThemeWithNotes(prisma, id);
      if (!deleted) throw new NotFoundError('Theme not found');
      return deleted;
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )

  // Reorder themes
  .patch(
    '/reorder',
    async (context) => {
      const { body } = context;
      const { orders } = body as { orders: Array<{ id: number; sortOrder: number }> };

      await Promise.all(
        orders.map(({ id, sortOrder }) =>
          prisma.theme.update({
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
          { maxItems: 500 },
        ),
      }),
    },
  )

  // Set default theme (per category: only one default per category)
  .patch('/:id/set-default', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError('無効なIDです');
    }
    const id = Number(params.id);

    // Get the theme to find its category
    const theme = await prisma.theme.findUnique({
      where: { id },
    });

    if (!theme) {
      throw new NotFoundError('テーマが見つかりません');
    }

    // Reset isDefault for themes in the same category only
    if (theme.categoryId) {
      await prisma.theme.updateMany({
        where: { categoryId: theme.categoryId, isDefault: true },
        data: { isDefault: false },
      });
    } else {
      // If no category, reset all themes without a category
      await prisma.theme.updateMany({
        where: { categoryId: null, isDefault: true },
        data: { isDefault: false },
      });
    }

    // Set the specified theme as default
    return await prisma.theme.update({
      where: { id },
      data: { isDefault: true },
      include: { category: true },
    });
  })

  // Setup theme from CLAUDE.md with directory initialization
  .use(themeSetupRoute)

  // Get branches from a repository URL
  .get('/branches', async (context) => {
    const { query } = context;
    const repositoryUrl = query.repositoryUrl as string | undefined;

    if (!repositoryUrl) {
      throw new ValidationError('repositoryUrl パラメータが必要です');
    }

    // Validate URL format. The trailing `.+` used to allow shell metacharacters
    // (" ; ` $ | &) through to a shell-string git command — a command-injection
    // sink reachable cross-site (GET bypasses the CSRF guard). Reject any
    // metacharacter, and run git via execFile (array args, no shell) below.
    if (
      !repositoryUrl.match(/^https?:\/\/.+\/.+\.git$|^https?:\/\/.+\/.+$/) ||
      /["'`;$|&<>\\\s]/.test(repositoryUrl)
    ) {
      throw new ValidationError('無効なリポジトリURLです');
    }

    try {
      // execFile (no shell): repositoryUrl is passed as a discrete argv element,
      // so metacharacters can never be interpreted even if the regex is loosened.
      const output = execFileSync('git', ['ls-remote', '--heads', repositoryUrl], {
        encoding: 'utf8',
        timeout: 10000, // 10 second timeout
        maxBuffer: 1024 * 1024, // 1MB buffer
      });

      // Parse output: format is "hash\trefs/heads/branch-name"
      const branches = output
        .trim()
        .split('\n')
        .filter((line) => line)
        .map((line) => {
          const match = line.match(/refs\/heads\/(.+)$/);
          return match ? match[1] : null;
        })
        .filter((branch): branch is string => branch !== null)
        .sort((a, b) => {
          // Sort: develop first, main second, master third, then alphabetically
          if (a === 'develop') return -1;
          if (b === 'develop') return 1;
          if (a === 'main') return -1;
          if (b === 'main') return 1;
          if (a === 'master') return -1;
          if (b === 'master') return 1;
          return a.localeCompare(b);
        });

      return {
        success: true,
        branches,
        count: branches.length,
      };
    } catch (error) {
      if (error instanceof Error) {
        // Check for common errors
        if (error.message.includes('not found') || error.message.includes('does not exist')) {
          throw new NotFoundError('リポジトリが見つかりません');
        }
        if (error.message.includes('timeout')) {
          throw new ValidationError('リポジトリへの接続がタイムアウトしました');
        }
        if (error.message.includes('Authentication failed')) {
          throw new ValidationError(
            '認証に失敗しました。プライベートリポジトリの場合は、SSH認証が必要です',
          );
        }
        throw new ValidationError(`ブランチ取得中にエラーが発生しました: ${error.message}`);
      }
      throw new ValidationError('ブランチ取得中に不明なエラーが発生しました');
    }
  });
