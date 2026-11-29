/** テーマの実行枠を、上限判定に使った状態を条件に予約する。 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma-postgres';
import { parseCompanions, serializeCompanions } from './companion-json';

export type ThemeReservation = NonNullable<
  Awaited<ReturnType<PrismaClient['themeAutoRun']['findFirst']>>
>;

/** 上限判断に使った先頭・同伴・稼働状態が揃う行だけを書き換える。 */
export async function writeThemeReservation(
  db: Pick<Prisma.TransactionClient, 'themeAutoRun'>,
  row: ThemeReservation,
  members: Array<{ taskId: number; since: number }>,
): Promise<boolean> {
  const { themeId, status, enabled, currentTaskId, companionTasksJson } = row;
  const [head, ...companions] = members;
  const changed = await db.themeAutoRun.updateMany({
    where: { themeId, status, enabled, currentTaskId, companionTasksJson },
    data: {
      status: head ? 'running' : status,
      currentTaskId: head?.taskId ?? null,
      companionTasksJson: serializeCompanions(companions),
      ...(head?.taskId !== currentTaskId && head ? { lastRunAt: new Date(head.since) } : {}),
    },
  });
  return changed.count === 1;
}

/** 既存の先頭と同伴を読み取り順のまま返す。 */
export function reservationMembers(row: ThemeReservation) {
  const companions = parseCompanions(row.companionTasksJson).filter(
    (c) => c.taskId !== row.currentTaskId,
  );
  return row.currentTaskId == null
    ? companions
    : [{ taskId: row.currentTaskId, since: row.lastRunAt?.getTime() ?? Date.now() }, ...companions];
}
