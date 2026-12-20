/**
 * awaiting-ci-display
 *
 * Display-only judgement of "does this task wait for CI or the merge?" for the progress strip and
 * the task list (task 2074). Not responsible for slot, merge or completion decisions — those stay
 * with awaiting-ci-lookup.ts.
 */
import { prisma } from '../../config';
import { AWAITING_REQUIRED_MERGE_CAUSE, isCiWaitTask } from './awaiting-ci';
import { readTaskAwaitingCi, type AwaitingCiEntry } from './awaiting-ci-lookup';
import { AUTO_MERGE_HELD_CAUSE, CI_WAIT_SKIPPED_CAUSES } from './record-only-causes';

/** Recorded by the HTTP save path, which never adds the required-merge hold. */
const PASSED_AWAITING_CI_CAUSE = 'verify_passed_awaiting_ci';
const AUTO_RUN_OFF_PREFIX = 'auto_run_off:';

/** The hold is a record-only cause, so this reader must not skip it. */
const SKIPPED_EXCEPT_HOLD = CI_WAIT_SKIPPED_CAUSES.filter((c) => c !== AUTO_MERGE_HELD_CAUSE);

type DisplayDb = Pick<typeof prisma, 'task' | 'workflowTransition' | 'themeAutoRun'>;

/** Why a task is shown as waiting. */
export interface DisplayMergeWait {
  cause: string;
  /** True only when the theme is confirmed to be stopping merges now. */
  autoRunOff: boolean;
}

/** A strip entry; `autoRunOff` is present only when auto-run being off is what holds the merge. */
export interface DisplayAwaitingCiEntry extends AwaitingCiEntry {
  autoRunOff?: true;
}

function holdReason(metadata: unknown): string | null {
  if (typeof metadata !== 'string') return null;
  try {
    const reason = (JSON.parse(metadata) as { reason?: unknown } | null)?.reason;
    return typeof reason === 'string' ? reason : null;
  } catch {
    return null;
  }
}

/**
 * NOTE: Keep in sync with canContinueAutoMerge (auto-merge-task-guard.ts): merges run only for an
 * enabled theme that is `running` or `idle`, or one with no auto-run row. A failed read answers
 * false — a stop is shown only when it is confirmed.
 */
async function themeStopsMerges(themeId: number, db: DisplayDb): Promise<boolean> {
  try {
    const run = await db.themeAutoRun.findFirst({
      where: { themeId },
      select: { enabled: true, status: true },
    });
    return !!run && !(run.enabled && (run.status === 'running' || run.status === 'idle'));
  } catch {
    return false;
  }
}

/**
 * Judge how one task should be shown.
 *
 * @param taskId - Task to check. / 対象タスクID
 * @param db - Client to read with. / 読み取りに使うクライアント
 * @returns The wait to show, or null when it is not shown. / 表示する待ち（出さないなら null）
 * @throws When the task or its records cannot be read. / タスクか記録の読み取り失敗時
 */
export async function readDisplayMergeWait(
  taskId: number,
  db: DisplayDb = prisma,
): Promise<DisplayMergeWait | null> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { status: true, workflowStatus: true, haltReason: true, themeId: true },
  });
  if (!task || !isCiWaitTask(task) || task.haltReason) return null;
  const last = await db.workflowTransition.findFirst({
    where: { taskId, NOT: { cause: { in: SKIPPED_EXCEPT_HOLD } } },
    orderBy: { createdAt: 'desc' },
    select: { cause: true, metadata: true },
  });
  if (last?.cause === PASSED_AWAITING_CI_CAUSE) return { cause: last.cause, autoRunOff: false };
  if (
    last?.cause === AUTO_MERGE_HELD_CAUSE &&
    holdReason(last.metadata)?.startsWith(AUTO_RUN_OFF_PREFIX)
  ) {
    const autoRunOff = task.themeId != null && (await themeStopsMerges(task.themeId, db));
    return { cause: last.cause, autoRunOff };
  }
  // Any other latest record is judged exactly as the scheduling readers judge it.
  return (await readTaskAwaitingCi(taskId, db))
    ? { cause: AWAITING_REQUIRED_MERGE_CAUSE, autoRunOff: false }
    : null;
}

/**
 * List the theme's tasks to show as waiting. A task whose read fails is left out.
 *
 * @param themeId - Theme. / テーマID
 * @param db - Client to read with. / 読み取りに使うクライアント
 * @returns Entries for the progress strip. / 帯に出す一覧
 */
export async function listDisplayAwaitingCi(
  themeId: number,
  db: DisplayDb = prisma,
): Promise<DisplayAwaitingCiEntry[]> {
  try {
    const tasks = await db.task.findMany({
      where: { themeId, status: 'in-progress', workflowStatus: 'verify_done', haltReason: null },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, title: true, updatedAt: true },
    });
    const out: DisplayAwaitingCiEntry[] = [];
    for (const task of tasks) {
      const wait = await readDisplayMergeWait(task.id, db).catch(() => null);
      if (!wait) continue;
      out.push({
        taskId: task.id,
        title: task.title,
        cause: wait.cause,
        since: task.updatedAt.toISOString(),
        ...(wait.autoRunOff ? { autoRunOff: true as const } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}
