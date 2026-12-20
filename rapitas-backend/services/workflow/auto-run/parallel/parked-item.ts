/**
 * parked-item
 *
 * DB side of the parked queue item (task 1600): writes and clears the mark,
 * reads the parked items of a candidate list, and reads what
 * {@link isParkStillHeld} needs to decide whether the wait has ended. The
 * selection helper that skips still-held candidates lives in parked-selection.ts.
 * Not responsible for releasing the theme slot (park-release.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { isTaskDecisionPending } from './decision-wait';
import {
  PARK_RESULT_PREFIX,
  buildParkResult,
  buildUnparkedResult,
  carriedResultKeys,
  isParkStillHeld,
  parseParkResult,
  type ParkHoldInputs,
  type ParkMark,
} from './parked-mark';
import { loadRepositoryPeerActiveTasks, repositoryThemeIds } from './repository-peers';
import { readThemeActiveSet } from './theme-active-set';

/** One parked queue item with its parsed mark. */
export interface ParkedItem {
  id: number;
  taskId: number;
  themeId: number | null;
  /** The stored string — the compare-and-set value for unparking. / 保存値そのもの */
  result: string;
  mark: ParkMark;
}

/** Collaborators the hold inputs read; injectable for tests. */
export interface ParkInputDeps {
  /** Unfinished prerequisites of a task (default: task-dependencies). */
  openPrerequisiteCount?: (taskId: number) => Promise<number>;
  /** Whether a task waits on a human (default: isTaskDecisionPending). */
  decisionPending?: (taskId: number) => Promise<boolean>;
  now?: () => Date;
}

type QueueModel = {
  updateMany: (a: unknown) => Promise<{ count: number }>;
  findMany: (a: unknown) => Promise<Array<Record<string, unknown>>>;
};
const queue = (prisma: PrismaClient) => prisma.workflowQueueItem as unknown as QueueModel;

/**
 * Write the mark on a queue item and leave it `queued`, only while it is still
 * the task's item in one of `fromStatuses` (a stop that cancelled it wins).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param args - Item, task, mark and the statuses it may be parked from; the
 *   state in `expectedResult` is kept beside the mark / 対象
 * @returns The stored string, or null when nothing was updated / 書いた値か null
 */
export async function parkQueueItem(
  prisma: PrismaClient,
  args: {
    itemId: number;
    taskId: number;
    mark: ParkMark;
    fromStatuses: string[];
    expectedResult?: string | null;
  },
): Promise<string | null> {
  const result = buildParkResult(args.mark, carriedResultKeys(args.expectedResult));
  const res = await queue(prisma).updateMany({
    where: {
      id: args.itemId,
      taskId: args.taskId,
      status: { in: args.fromStatuses },
      ...(args.expectedResult !== undefined ? { result: args.expectedResult } : {}),
    },
    data: { status: 'queued', result },
  });
  return res.count === 1 ? result : null;
}

/**
 * Clear the mark, keeping the state stored beside it. The only way a mark is
 * removed; compare-and-set on the stored string so two selectors cannot both
 * unpark the same item.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Parked item as read / 読んだ待機項目
 * @returns True when this call cleared it / 消せたら true
 */
export async function unparkQueueItem(
  prisma: PrismaClient,
  item: Pick<ParkedItem, 'id' | 'result'>,
): Promise<boolean> {
  const res = await queue(prisma).updateMany({
    where: { id: item.id, status: 'queued', result: item.result },
    data: { result: buildUnparkedResult(item.result) },
  });
  return res.count === 1;
}

/**
 * Parked `queued` items of the given tasks.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskIds - Tasks to look up / 対象タスク
 * @param themeId - Only items tagged with this theme, when given / テーマで絞る場合
 * @returns Parked items with parsed marks (malformed marks skipped) / 待機項目
 */
export async function readParkedItems(
  prisma: PrismaClient,
  taskIds: number[],
  themeId?: number,
): Promise<ParkedItem[]> {
  if (taskIds.length === 0) return [];
  const rows = await queue(prisma).findMany({
    where: {
      ...(themeId != null ? { themeId: { in: [themeId] } } : {}),
      taskId: { in: taskIds },
      status: 'queued',
      result: { startsWith: PARK_RESULT_PREFIX },
    },
    select: { id: true, taskId: true, themeId: true, result: true },
  });
  const out: ParkedItem[] = [];
  for (const r of rows) {
    const mark = parseParkResult(r.result as string | null);
    if (!mark) continue;
    out.push({
      id: r.id as number,
      taskId: r.taskId as number,
      themeId: (r.themeId as number | null) ?? null,
      result: r.result as string,
      mark,
    });
  }
  return out;
}

/**
 * Tasks the implementer re-check counts as active opponents for `themeId`: the
 * theme's own head and companions plus the repository peers of the other
 * themes. The same two reads recheck-gate.ts uses by default, so the hold and
 * its release share one definition.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme of the parked task / 待機中タスクのテーマ
 * @returns Active opponent task ids / 動作中の相手
 * @throws {Error} When the theme's running set is unreadable / 動作中集合が読めないとき
 */
export async function loadRecheckPeerTaskIds(
  prisma: PrismaClient,
  themeId: number,
): Promise<Set<number>> {
  const set = await readThemeActiveSet(prisma, themeId);
  if (!set.readable) throw new Error(`theme ${themeId} running set unreadable`);
  const peers = await loadRepositoryPeerActiveTasks(prisma, themeId, { strict: true });
  return new Set<number>([
    ...(set.headTaskId != null ? [set.headTaskId] : []),
    ...set.companions.map((c) => c.taskId),
    ...peers.map((p) => p.taskId),
  ]);
}

/**
 * Numbers of the open PRs linked to tasks of the theme's repository — the same
 * set the overlap guard collects its PRs from. Read by linked task, never by
 * PR number alone: a number is unique only within one repository.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme of the parked task / 待機中タスクのテーマ
 * @returns Open PR numbers / open のPR番号
 * @throws {Error} When a read fails / 読み取り失敗時
 */
async function loadRepositoryOpenPrNumbers(
  prisma: PrismaClient,
  themeId: number,
): Promise<Set<number>> {
  const { themeIds } = await repositoryThemeIds(prisma, themeId, undefined, { strict: true });
  const tasks = await prisma.task.findMany({
    where: { themeId: { in: themeIds.length > 0 ? themeIds : [themeId] } },
    select: { id: true },
  });
  if (tasks.length === 0) return new Set();
  const open = await prisma.gitHubPullRequest.findMany({
    where: { state: 'open', linkedTaskId: { in: tasks.map((t) => t.id) } },
    select: { prNumber: true },
  });
  return new Set(open.map((p) => p.prNumber));
}

async function defaultOpenPrerequisiteCount(taskId: number): Promise<number> {
  const { openPrerequisites } = await import('../../../task/task-dependencies');
  return (await openPrerequisites(taskId)).length;
}

/**
 * Read the inputs {@link isParkStillHeld} needs for one parked item. A failed
 * read leaves its field unset, which keeps the item waiting.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Parked item / 待機項目
 * @param deps - Test overrides / テスト用差し替え
 * @returns Hold inputs / 判定の材料
 */
export async function loadParkHoldInputs(
  prisma: PrismaClient,
  item: ParkedItem,
  deps: ParkInputDeps = {},
): Promise<ParkHoldInputs> {
  const inputs: ParkHoldInputs = { now: (deps.now ?? (() => new Date()))() };
  try {
    if (item.mark.kind === 'recheck' && item.themeId != null) {
      inputs.activePeerTaskIds = await loadRecheckPeerTaskIds(prisma, item.themeId);
    } else if (item.mark.kind === 'overlap' && item.themeId != null) {
      inputs.openPrNumbers = await loadRepositoryOpenPrNumbers(prisma, item.themeId);
    } else if (item.mark.kind === 'dependency') {
      const count = deps.openPrerequisiteCount ?? defaultOpenPrerequisiteCount;
      inputs.openPrerequisiteCount = await count(item.taskId);
    } else if (item.mark.kind === 'approval') {
      const row = await prisma.task.findUnique({
        where: { id: item.taskId },
        select: { workflowStatus: true },
      });
      inputs.workflowStatus = row?.workflowStatus ?? null;
    } else if (item.mark.kind === 'decision') {
      inputs.decisionPending = deps.decisionPending
        ? await deps.decisionPending(item.taskId)
        : await isTaskDecisionPending(prisma, item.taskId);
    } else if (item.mark.kind === 'visual_direction') {
      const { isVisualQuestionPending } =
        await import('../../visual-direction/visual-direction-store');
      inputs.visualQuestionPending = await isVisualQuestionPending(
        prisma,
        item.mark.peerTaskIds[0],
      );
    }
  } catch {
    // Unreadable input: the field stays unset and the item keeps waiting.
  }
  return inputs;
}

/**
 * Whether a parked item must keep waiting, reading its inputs first.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Parked item / 待機項目
 * @param deps - Test overrides / テスト用差し替え
 * @returns True while still held / まだ待つなら true
 */
export async function isParkedItemStillHeld(
  prisma: PrismaClient,
  item: ParkedItem,
  deps: ParkInputDeps = {},
): Promise<boolean> {
  return isParkStillHeld(item.mark, await loadParkHoldInputs(prisma, item, deps));
}
