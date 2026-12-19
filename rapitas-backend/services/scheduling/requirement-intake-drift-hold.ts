/**
 * requirement-intake-drift-hold
 *
 * Keeps a not-yet-started [DOC] task out of auto-run while the intake adds the
 * tasks it has to wait for, and releases it once its prerequisites are in step.
 * Not responsible for deciding those prerequisites
 * (requirement-intake-drift-deps.ts).
 */
import { prisma } from '../../config/database';
import { DRIFT_TASK_PREFIX } from '../organization/spec-drift';
import { INBOX_INVALIDATE_CAPABILITY } from '../supervision/decision-inbox-ownership';

/**
 * Label marking an exclusion this module set, followed by the time in ms. A
 * label (no schema change) survives a restart and tells it apart from a
 * person's exclusion.
 */
export const DRIFT_HOLD_LABEL_PREFIX = 'drift-sync-hold:';

/**
 * Stored labels (a JSON string array); anything unreadable counts as none.
 *
 * @param raw - Task.labels as stored / 保存されたラベル
 * @returns The labels / ラベル一覧
 */
function parseLabels(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string') : [];
  } catch {
    return [];
  }
}

const isHoldMark = (label: string) => label.startsWith(DRIFT_HOLD_LABEL_PREFIX);

/**
 * The labels to store on a task being held now.
 *
 * @param raw - Current Task.labels / 現在のラベル
 * @returns The labels with a fresh hold mark / 保留の印を付けたラベル
 */
export function withHoldMark(raw: unknown): string {
  const others = parseLabels(raw).filter((l) => !isHoldMark(l));
  return JSON.stringify([...others, `${DRIFT_HOLD_LABEL_PREFIX}${Date.now()}`]);
}

/**
 * Whether a task is a [DOC] task nobody has started.
 *
 * @param task - Title and state / 題名と状態
 * @returns True when its prerequisites may still be rewritten / 依存を書き換えてよければ true
 */
export function isUnstartedDoc(task: {
  title: string;
  status: string;
  workflowStatus: string | null;
}): boolean {
  return (
    task.title.trimStart().startsWith(DRIFT_TASK_PREFIX) &&
    (task.status === 'todo' || task.status === 'draft') &&
    (!task.workflowStatus || task.workflowStatus === 'draft')
  );
}

/**
 * Exclude every not-yet-started [DOC] task of a theme from auto-run. Call before
 * filing a task it has to wait for, so it cannot be selected in between.
 *
 * @param themeId - Theme being filed into / 起票先のテーマ
 * @throws {Error} When a task that still needs holding could not be held / 保留できなかった場合
 */
export async function holdUnstartedDocs(themeId: number): Promise<void> {
  const tasks = await prisma.task.findMany({
    where: { themeId },
    select: {
      id: true,
      title: true,
      status: true,
      workflowStatus: true,
      labels: true,
      autoRunExcluded: true,
    },
  });
  for (const task of tasks) {
    // A person's exclusion is already in force and is not this module's to lift.
    if (task.autoRunExcluded || !isUnstartedDoc(task)) continue;
    const claimed = await prisma.task.updateMany({
      where: {
        id: task.id,
        status: task.status,
        workflowStatus: task.workflowStatus,
        labels: task.labels,
        autoRunExcluded: false,
      },
      data: { autoRunExcluded: true, labels: withHoldMark(task.labels) },
    });
    if (claimed.count > 0) continue;

    const now = await prisma.task.findUnique({
      where: { id: task.id },
      select: { title: true, status: true, workflowStatus: true, autoRunExcluded: true },
    });
    if (now && !now.autoRunExcluded && isUnstartedDoc(now)) {
      throw new Error(`Could not hold the [DOC] task #${task.id} out of auto-run`);
    }
  }
}

/**
 * Lift the exclusion this module set and drop its mark. An exclusion a person
 * set or confirmed after the hold began stays.
 *
 * @param taskId - A [DOC] task / [DOC] のタスク
 */
export async function releaseDriftHold(taskId: number): Promise<void> {
  const before = await prisma.task.findUnique({ where: { id: taskId }, select: { labels: true } });
  if (!parseLabels(before?.labels).some(isHoldMark)) return;

  await prisma.$transaction(async (tx) => {
    // Same-value write first: it takes the row's write order before the reads below.
    const locked = await tx.task.updateMany({
      where: { id: taskId, autoRunExcluded: true },
      data: { autoRunExcluded: true },
    });
    const task = await tx.task.findUnique({ where: { id: taskId }, select: { labels: true } });
    const labels = parseLabels(task?.labels);
    const mark = labels.find(isHoldMark);
    if (!mark) return;

    let lift = locked.count === 1;
    if (lift) {
      // An unreadable time falls back to 0, so any person's record keeps the exclusion.
      const heldAt = Number(mark.slice(DRIFT_HOLD_LABEL_PREFIX.length)) || 0;
      const personSet = await tx.assistantAction.findFirst({
        where: {
          taskId,
          capabilityId: INBOX_INVALIDATE_CAPABILITY,
          createdAt: { gte: new Date(heldAt) },
        },
        select: { id: true },
      });
      lift = !personSet;
    }
    await tx.task.update({
      where: { id: taskId },
      data: {
        labels: JSON.stringify(labels.filter((l) => !isHoldMark(l))),
        ...(lift ? { autoRunExcluded: false } : {}),
      },
    });
  });
}
