/**
 * ParentGoalFields
 *
 * Lets a child or follow-up task take its parent's goal (projectId) and
 * milestone. Not responsible for checking that the two agree: a parent that
 * already disagrees is copied as is, so a split never fails on it.
 */

/** The goal columns of a task row. */
export interface GoalColumns {
  projectId?: number | null;
  milestoneId?: number | null;
}

/** `data` fragment holding only the goal columns that are set. */
export interface GoalLink {
  projectId?: number;
  milestoneId?: number;
}

/** The one delegate method readParentGoalLink needs, from a client or a tx. */
export interface TaskGoalReader {
  task: {
    findFirst: (args: {
      where: { id: number };
      select: { projectId: true; milestoneId: true };
    }) => Promise<GoalColumns | null>;
  };
}

/**
 * The `data` fragment that files a child under its parent's goal and milestone.
 *
 * @param parent - The parent row, or null when it was not found / 親行(無ければnull)
 * @returns The parent's non-null columns / 親の値がある列だけ
 */
export function inheritGoalLink(parent: GoalColumns | null | undefined): GoalLink {
  return {
    ...(typeof parent?.projectId === 'number' ? { projectId: parent.projectId } : {}),
    ...(typeof parent?.milestoneId === 'number' ? { milestoneId: parent.milestoneId } : {}),
  };
}

/**
 * Look up a parent task's goal and milestone and return them as a `data` fragment.
 *
 * Uses findFirst so the read stays on the transaction client passed in (see
 * readParentWorkspace).
 *
 * @param client - A Prisma client or interactive-transaction client / Prisma クライアントまたは tx
 * @param parentId - The parent task id / 親タスクID
 * @returns The parent's non-null columns / 親の値がある列だけ
 */
export async function readParentGoalLink(
  client: TaskGoalReader,
  parentId: number,
): Promise<GoalLink> {
  const parent = await client.task.findFirst({
    where: { id: parentId },
    select: { projectId: true, milestoneId: true },
  });
  return inheritGoalLink(parent);
}

/**
 * The goal columns of a child created through a request. A request that names
 * either column keeps exactly what it named: filling the other from the parent
 * could pair a goal with another goal's milestone.
 *
 * @param requested - Goal and milestone of the request / 要求の指定値
 * @param parent - The parent row / 親行
 * @returns Columns to write on the child / 子に書く列
 */
export function resolveChildGoalLink(
  requested: GoalColumns,
  parent: GoalColumns | null | undefined,
): GoalLink {
  const { projectId, milestoneId } = requested;
  if (!projectId && !milestoneId) return inheritGoalLink(parent);
  return {
    ...(projectId ? { projectId } : {}),
    ...(milestoneId ? { milestoneId } : {}),
  };
}
