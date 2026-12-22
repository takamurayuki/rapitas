/**
 * task-theme-goal
 *
 * A theme's default goal (Theme.projectId): copying it onto a new task,
 * checking it before a theme stores it, and dropping it when the goal is
 * deleted. Not responsible for writing tasks or themes.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma-postgres';
import { ValidationError } from '../../middleware/error-handler';

/** The two reads made here; both are optional so a partial client is accepted. */
interface ThemeGoalReader {
  theme?: { findUnique?(args: { where: { id: number } }): PromiseLike<unknown> };
  project?: { findUnique?(args: { where: { id: number } }): PromiseLike<unknown> };
}

const isEntityId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/**
 * The create columns with the theme's goal added, when the request names a
 * theme but neither a goal nor a milestone. A goal that no longer exists is
 * skipped. A milestone is never added.
 *
 * @param db - Client to read the theme and goal with / 参照用クライアント
 * @param data - Create columns of the task / タスク作成の列
 * @returns The same object, or a copy with projectId / 元のまま、または projectId を足した複製
 */
export async function withThemeGoal<T>(db: object, data: T): Promise<T> {
  if (typeof data !== 'object' || data === null) return data;
  const { themeId, projectId, milestoneId } = data as Record<string, unknown>;
  // A milestone belongs to its own goal, which the theme's must not contradict.
  if (projectId != null || milestoneId != null || !isEntityId(themeId)) return data;

  const reader = db as ThemeGoalReader;
  // NOTE: No `select`, so a client generated before the column reads undefined
  // instead of rejecting the query; optional calls accept clients without theme.
  const theme = (await reader.theme?.findUnique?.({ where: { id: themeId } })) as {
    projectId?: number | null;
  } | null;
  const goalId = theme?.projectId;
  if (!isEntityId(goalId)) return data;
  // NOTE: A self-healed SQLite column has no foreign key, so the id may be stale.
  const goal = await reader.project?.findUnique?.({ where: { id: goalId } });
  return goal ? { ...data, projectId: goalId } : data;
}

/**
 * Run a theme write, checking the requested goal in the same transaction so it
 * cannot be deleted between the check and the write.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param projectId - Requested goal; undefined or null needs no check / 指定されたゴール
 * @param write - The theme write / テーマの書き込み
 * @returns What the write returned / 書き込みの結果
 * @throws {ValidationError} When the goal does not exist / ゴールが存在しない場合
 */
export async function writeWithGoal<T>(
  prisma: PrismaClient,
  projectId: number | null | undefined,
  write: (db: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (projectId === undefined || projectId === null) return write(prisma);
  return prisma.$transaction(async (tx) => {
    const goal = isEntityId(projectId)
      ? await tx.project.findUnique({ where: { id: projectId } })
      : null;
    if (!goal) {
      throw new ValidationError(`ゴール(ID: ${projectId})が見つかりません`, 'GOAL_NOT_FOUND');
    }
    return write(tx);
  });
}

/**
 * Empty the default goal of every theme that pointed at a deleted goal.
 *
 * @param tx - Transaction that deletes the goal / ゴールを削除するトランザクション
 * @param goalId - The deleted goal / 削除したゴール
 */
export async function releaseThemesFromGoal(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  goalId: number,
): Promise<void> {
  // NOTE: Raw SQL because a self-healed SQLite column has no ON DELETE SET NULL.
  await tx.$executeRaw`UPDATE "Theme" SET "projectId" = NULL WHERE "projectId" = ${goalId}`;
}
