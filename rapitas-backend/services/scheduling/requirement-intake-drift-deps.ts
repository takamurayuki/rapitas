/**
 * requirement-intake-drift-deps
 *
 * Makes the documentation follow-up ([DOC]) wait for its theme's feature
 * ([F-NN]) and screen ([UI]) tasks, so the document is written back once, after
 * the work. Not responsible for deciding whether to file that follow-up or what
 * it says (services/organization/spec-drift.ts).
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { createTask } from '../task/task-mutations';
import type { DependencyDb } from '../task/task-dependencies';
import {
  DRIFT_TASK_PREFIX,
  TITLE_FEATURE_LABEL,
  type DriftTaskPayload,
} from '../organization/spec-drift';
import { SCREEN_TASK_PREFIX } from '../organization/screen-task-payload';
import { isUnstartedDoc, releaseDriftHold, withHoldMark } from './requirement-intake-drift-hold';

const log = createLogger('scheduling:requirement-intake-drift-deps');

/** The task columns the sync reads. */
export interface ThemeTaskRow {
  id: number;
  title: string;
  status: string;
  workflowStatus: string | null;
  description: string | null;
}

/** Thrown inside the save transaction when the follow-up moved since it was read. */
class DriftSyncInterrupted extends Error {}

/**
 * Whether a title is that of a task the [DOC] follow-up waits for.
 *
 * @param title - Task title / タスク名
 * @returns True for a feature or screen task / 機能か画面のタスクなら true
 */
export function isWaitedTitle(title: string): boolean {
  return TITLE_FEATURE_LABEL.test(title) || title.trimStart().startsWith(SCREEN_TASK_PREFIX);
}

/**
 * The tasks a follow-up has to wait for: feature and screen tasks, and the
 * tasks split or carved out of them.
 *
 * @param tasks - Every task of one theme / テーマの全タスク
 * @param followUpMarkers - First-line prefixes naming the origin task / 分割元の印
 * @returns Ids of those tasks, whatever their status / 対象タスクID(状態は問わない)
 */
export function driftWaitTargets(
  tasks: readonly ThemeTaskRow[],
  followUpMarkers: readonly string[],
): Set<number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // Only the first line: a follow-up quotes the original description further
  // down, so a marker in the body says nothing about this task.
  const originOf = (task: ThemeTaskRow): ThemeTaskRow | undefined => {
    const firstLine = (task.description ?? '').split('\n', 1)[0].trim();
    const marker = followUpMarkers.find((m) => firstLine.startsWith(m));
    const id = marker ? /^(\d+)(?=\s|$)/.exec(firstLine.slice(marker.length))?.[1] : undefined;
    return id ? byId.get(Number(id)) : undefined;
  };

  const targets = new Set<number>();
  for (const task of tasks) {
    const visited = new Set<number>();
    let node: ThemeTaskRow | undefined = task;
    while (node && !visited.has(node.id)) {
      visited.add(node.id);
      // A follow-up of the documentation task is documentation work, not a target.
      if (node.title.trimStart().startsWith(DRIFT_TASK_PREFIX)) break;
      if (isWaitedTitle(node.title)) {
        targets.add(task.id);
        break;
      }
      node = originOf(node);
    }
  }
  return targets;
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((id) => set.has(id));
}

/** Saves the follow-up's prerequisites; false when they could not be reconciled. */
async function reconcile(
  doc: ThemeTaskRow,
  tasks: readonly ThemeTaskRow[],
  targets: ReadonlySet<number>,
): Promise<boolean> {
  const { listPrerequisites, setPrerequisites } = await import('../task/task-dependencies');
  const current = (await listPrerequisites(doc.id)).map((p) => p.id);

  const waited = tasks.filter((t) => targets.has(t.id));
  const cancelled = new Set(waited.filter((t) => t.status === 'cancelled').map((t) => t.id));
  // NOTE: setPrerequisites replaces the whole set, so links a person added (and
  // finished ones) have to be passed back in.
  const kept = current.filter((id) => !cancelled.has(id));
  const additions = new Set(
    waited
      .filter((t) => t.status !== 'done' && t.status !== 'cancelled' && !current.includes(t.id))
      .map((t) => t.id),
  );

  // Re-read inside the save transaction: a follow-up that started, or whose
  // links changed, since the read above must not be rewritten.
  const guard = async (tx: Pick<DependencyDb, 'task' | 'taskDependency'>) => {
    const claimed = await tx.task.updateMany({
      where: { id: doc.id, status: doc.status, workflowStatus: doc.workflowStatus },
      data: { updatedAt: new Date() },
    });
    const stored = await tx.taskDependency.findMany({
      where: { taskId: doc.id },
      select: { taskId: true, dependsOnTaskId: true },
    });
    const storedIds = stored.map((e) => e.dependsOnTaskId);
    if (claimed.count === 0 || !sameIds(storedIds, current)) throw new DriftSyncInterrupted();
  };

  for (;;) {
    const next = [...kept, ...additions];
    if (sameIds(next, current)) return true;
    try {
      const result = await setPrerequisites(doc.id, next, guard);
      if (result.ok) return true;
      // cycle[1] is what the follow-up would wait for directly: drop just that one.
      if (result.code !== 'cycle' || !additions.delete(result.cycle[1])) {
        log.warn({ taskId: doc.id, result }, 'Could not register the [DOC] prerequisites');
        return false;
      }
    } catch (err) {
      if (err instanceof DriftSyncInterrupted) return false;
      throw err;
    }
  }
}

/**
 * Bring every not-yet-started [DOC] task of a theme in line with the feature and
 * screen tasks it has to wait for, then release its hold. A task that could not
 * be reconciled stays held for the next intake.
 *
 * @param themeId - Theme being scanned / 対象テーマ
 * @returns True when every such task was reconciled / 全件を整合できたら true
 * @throws {Error} When a read or write fails / 読み書きに失敗した場合
 */
export async function syncDriftDependencies(themeId: number): Promise<boolean> {
  const tasks: ThemeTaskRow[] = await prisma.task.findMany({
    where: { themeId },
    select: { id: true, title: true, status: true, workflowStatus: true, description: true },
  });
  const docs = tasks.filter(isUnstartedDoc);
  // A held task that has since started is only let back in; its links stay.
  for (const task of tasks) {
    if (task.title.trimStart().startsWith(DRIFT_TASK_PREFIX) && !isUnstartedDoc(task)) {
      await releaseDriftHold(task.id);
    }
  }
  if (docs.length === 0) return true;

  // Imported here so loading the intake does not pull the split and plan-growth
  // modules in.
  const { SPLIT_MARKER_PREFIX } =
    await import('../workflow/task-fit/auto-split/task-fit-split-judge');
  const { CARVE_OUT_MARKER_PREFIX } = await import('../workflow/plan-growth/plan-carve-out');
  const targets = driftWaitTargets(tasks, [SPLIT_MARKER_PREFIX, CARVE_OUT_MARKER_PREFIX]);

  let reconciled = true;
  for (const doc of docs) {
    if (await reconcile(doc, tasks, targets)) await releaseDriftHold(doc.id);
    else reconciled = false;
  }
  return reconciled;
}

/**
 * File a [DOC] task that auto-run cannot select before its prerequisites exist.
 *
 * NOTE: createTask awaits a complexity analysis after the INSERT, long enough
 * for auto-run to start a task that has no prerequisites yet. The row is
 * therefore inserted held and released only once a sync succeeded; after a
 * failure the next intake retries.
 *
 * @param payload - The follow-up task fields / 起票内容
 * @returns The created task, or a falsy value / 作成したタスク
 */
export async function fileHeldDriftTask(payload: DriftTaskPayload) {
  const filingDb = prisma.$extends({
    query: {
      task: {
        create({ args, query }) {
          args.data = {
            ...args.data,
            autoRunExcluded: true,
            labels: withHoldMark(args.data.labels),
          };
          return query(args);
        },
      },
    },
  }) as typeof prisma;
  const task = await createTask(filingDb, { ...payload, status: 'todo' });
  if (!task) return task;

  try {
    if (!(await syncDriftDependencies(payload.themeId))) {
      log.warn({ taskId: task.id }, '[DOC] task stays out of auto-run: prerequisites not set');
    }
  } catch (err) {
    log.warn(
      { err, taskId: task.id },
      '[DOC] task stays out of auto-run: prerequisite sync failed',
    );
  }
  return task;
}
