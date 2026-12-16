/**
 * dependency-refs-table
 *
 * Checks the ids a task's text names against the dependency table, which is the
 * authority on order. Does not read the text itself (see dependency-refs).
 */

/** The one table read this module needs. */
interface DependencyReader {
  taskDependency?: {
    findMany?: (args: {
      where: { taskId: { in: number[] }; dependsOnTaskId: number };
      select: { taskId: true };
    }) => Promise<Array<{ taskId: number }>>;
  };
}

/**
 * Drop the named tasks that already wait for this task in the dependency table.
 *
 * NOTE: The text reader matches "N に依存" wherever it stands, so a sentence that REFUSES a
 * dependency reads as one. Task 1957's plan said "1957 を 1958 に依存させると循環し、両方が
 * 止まる" and was kept out as "depends on unfinished task 1958" (2026-12-16), while 1958
 * waited for 1957 in the table. A task cannot wait for one that waits for it.
 * Fails closed: when the table cannot be read every named task is kept.
 *
 * @param prisma - Client with the dependency table / 依存テーブルを持つクライアント
 * @param selfId - The task whose text was read / 文面を読んだタスク
 * @param refs - Ids the text names / 文面が名指ししたID
 * @returns The ids that can still be prerequisites / 依存先でありうるID
 */
export async function dropRefsWaitingOnSelf(
  prisma: unknown,
  selfId: number,
  refs: number[],
): Promise<number[]> {
  if (refs.length === 0) return refs;
  const findMany = (prisma as DependencyReader).taskDependency?.findMany;
  if (!findMany) return refs;
  try {
    const rows = await findMany({
      where: { taskId: { in: refs }, dependsOnTaskId: selfId },
      select: { taskId: true },
    });
    const waiting = new Set(rows.map((r) => r.taskId));
    return refs.filter((id) => !waiting.has(id));
  } catch {
    return refs;
  }
}
