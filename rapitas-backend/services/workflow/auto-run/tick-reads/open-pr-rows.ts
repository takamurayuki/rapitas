/**
 * open-pr-rows
 *
 * The open PR rows linked to tasks of the given themes (task 1683). Reads from
 * the open PRs first, so the cost does not grow with the themes' finished
 * tasks. Not responsible for the remote state or changed files of those PRs.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { usesLegacyTickReads } from './tick-read-mode';

const PR_SELECT = { prNumber: true, linkedTaskId: true, createdAt: true } as const;

/** One open PR row. */
export interface OpenPrRow {
  prNumber: number;
  linkedTaskId: number | null;
  createdAt: Date | null;
}

/**
 * Read the open PRs linked to a task of one of the themes.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeIds - Themes (at least one) / テーマID一覧
 * @returns PR rows / PRの行
 * @throws {Error} When a read fails / 読み取り失敗時
 */
export async function loadOpenPrRows(
  prisma: PrismaClient,
  themeIds: number[],
): Promise<OpenPrRow[]> {
  const inThemes =
    themeIds.length === 1 ? { themeId: themeIds[0]! } : { themeId: { in: themeIds } };
  if (usesLegacyTickReads()) {
    const tasks = await prisma.task.findMany({ where: inThemes, select: { id: true } });
    if (tasks.length === 0) return [];
    return prisma.gitHubPullRequest.findMany({
      where: { state: 'open', linkedTaskId: { in: tasks.map((t) => t.id) } },
      select: PR_SELECT,
    });
  }
  const rows = await prisma.gitHubPullRequest.findMany({
    where: { state: 'open', linkedTaskId: { not: null } },
    select: PR_SELECT,
  });
  if (rows.length === 0) return [];
  const tasks = await prisma.task.findMany({
    where: { ...inThemes, id: { in: rows.map((r) => r.linkedTaskId!) } },
    select: { id: true },
  });
  const own = new Set(tasks.map((t) => t.id));
  return rows.filter((r) => r.linkedTaskId != null && own.has(r.linkedTaskId));
}
