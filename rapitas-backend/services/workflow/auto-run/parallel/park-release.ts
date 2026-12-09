/**
 * park-release
 *
 * Gives a theme slot back for a task that cannot progress right now (task
 * 1600): its queue item stays `queued` with a parked mark, the task's status
 * and workflowStatus are not touched, and one `theme_slot_parked` transition
 * records who it waits on. Shared by the runner (a hold before the
 * implementer) and the operator API. Not responsible for deciding to hold, nor
 * for unparking (selection does that through parked-item.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability';
import { withTaskLifecycleLock } from '../../task-lifecycle-lock';
import { isParkedResult, type ParkMark } from './parked-mark';
import { parkQueueItem, unparkQueueItem } from './parked-item';
import { releaseThemeSlot } from './theme-active-set';
import { notifyAutoRunWake } from '../wake/auto-run-wake';

const log = createLogger('park-release');

/** Transition cause written when a slot is given back for a wait. */
export const THEME_SLOT_PARKED_CAUSE = 'theme_slot_parked';
/** Transition cause written when an operator gives a task's slot back (task 1600). */
export const OPERATOR_RELEASE_CAUSE = 'theme_slot_released_by_operator';
/** How long an operator release keeps the task from being selected again (the overlap ceiling). */
export const OPERATOR_HOLD_MS = 30 * 60_000;

/** What to park. */
export interface ParkReleaseInput {
  taskId: number;
  themeId: number;
  itemId: number;
  /** The task's workflowStatus, recorded unchanged on the transition. / 現在の状態 */
  workflowStatus: string;
  mark: ParkMark;
  /** Item statuses it may be parked from (the runner owns a `running` item). / 対象の状態 */
  fromStatuses: string[];
  /** 読取時の保存値。操作要求同士の上書きを防ぐ。 */
  expectedResult?: string | null;
  /** Transition actor and cause (operator: user / theme_slot_released_by_operator). */
  actor?: 'system' | 'user';
  cause?: string;
  /** Extra transition metadata (operator reason / source). / 追加の記録 */
  metadata?: Record<string, unknown>;
}

/** Collaborators, injectable for tests. */
export interface ParkReleaseDeps {
  /** Runs after the slot was given back (default: push the UI update; the tick selects next). */
  afterRelease?: (themeId: number) => Promise<void> | void;
}

/** `parked` = slot given back; `not_queued` = the item moved on (stop won); `not_member` = no slot. */
export type ParkReleaseOutcome = 'parked' | 'not_queued' | 'not_member';

async function defaultAfterRelease(themeId: number): Promise<void> {
  const { broadcastAutoRunUpdateImpl } = await import('../auto-run-lifecycle');
  broadcastAutoRunUpdateImpl(themeId);
}

/**
 * Park the item, then give the theme slot back, under the task's lifecycle lock.
 * A task that held no slot is unparked again so the legacy re-queue applies.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param input - Task, item and mark / 対象と印
 * @param deps - Test overrides / テスト用差し替え
 * @returns What was done / 実施内容
 */
export async function parkAndReleaseSlot(
  prisma: PrismaClient,
  input: ParkReleaseInput,
  deps: ParkReleaseDeps = {},
): Promise<ParkReleaseOutcome> {
  const park = async (db: PrismaClient) => {
    const result = await parkQueueItem(db, {
      itemId: input.itemId,
      taskId: input.taskId,
      mark: input.mark,
      fromStatuses: input.fromStatuses,
      expectedResult: input.expectedResult,
    });
    if (!result) return 'not_queued' as const;
    const released = await releaseThemeSlot(
      db,
      input.themeId,
      input.taskId,
      'released',
      undefined,
      // 操作は例外で全体を巻き戻す。runner は再試行後に印を外して再投入する。
      input.actor === 'user',
    );
    if (released === 'not_member') {
      // Holding no slot, the mark would only hide the item from dispatch with nothing to free.
      await unparkQueueItem(db, { id: input.itemId, result });
      return 'not_member' as const;
    }
    await recordParked(db, input, released);
    return 'parked' as const;
  };
  // 操作理由の保存と枠解放を一体化する。保存失敗なら操作を巻き戻し、再試行できる。
  const outcome = await withTaskLifecycleLock(input.taskId, () =>
    input.actor === 'user'
      ? prisma.$transaction((tx) => park(tx as unknown as PrismaClient))
      : park(prisma),
  );
  if (outcome !== 'parked') return outcome;
  // NOTE: the operator path released inside a transaction client, which never wakes (a rollback
  // must not); the commit has happened here, so wake once. The system path woke via its plain client.
  if (input.actor === 'user') notifyAutoRunWake('slot_released');
  logCycleEvent('task.deferred', {
    cause: THEME_SLOT_PARKED_CAUSE,
    task: input.taskId,
    theme: input.themeId,
    kind: input.mark.kind,
    peers: input.mark.peerTaskIds,
    prs: input.mark.peerPrNumbers,
    files: input.mark.files.slice(0, 20),
    msg: 'task cannot progress now — theme slot given back, item parked',
  });
  log.info(
    { taskId: input.taskId, themeId: input.themeId, kind: input.mark.kind },
    '[park-release] slot given back; the next tick selects a task that can progress',
  );
  try {
    await (deps.afterRelease ?? defaultAfterRelease)(input.themeId);
  } catch (err) {
    log.warn({ err, themeId: input.themeId }, '[park-release] post-release hook failed');
  }
  return 'parked';
}

async function recordParked(
  prisma: PrismaClient,
  input: ParkReleaseInput,
  released: string,
): Promise<void> {
  try {
    await prisma.workflowTransition.create({
      data: {
        taskId: input.taskId,
        fromStatus: input.workflowStatus,
        toStatus: input.workflowStatus,
        actor: input.actor ?? 'system',
        cause: input.cause ?? THEME_SLOT_PARKED_CAUSE,
        metadata: JSON.stringify({
          themeId: input.themeId,
          kind: input.mark.kind,
          peerTaskIds: input.mark.peerTaskIds,
          peerPrNumbers: input.mark.peerPrNumbers,
          files: input.mark.files.slice(0, 50),
          until: input.mark.until,
          slot: released,
          ...input.metadata,
        }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId: input.taskId }, '[park-release] transition write failed');
    if (input.actor === 'user') throw err;
  }
}

/** Result of an operator release. */
export type OperatorReleaseOutcome =
  | { ok: true; themeId: number; until: string }
  | { ok: false; reason: 'not_found' | 'not_in_slot' | 'running' | 'already_parked' };

/**
 * Give a task's theme slot back on an operator's request, without ending the
 * task: its queued item is parked with an `operator` mark until `until`, so the
 * next selection passes it over, and the reason is kept on the transition.
 * A running item is refused — parking it would leave an implementer running
 * without a slot. Only a queued item that carries no other state is parked.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task whose slot is freed / 枠を手放すタスク
 * @param request - Operator reason and header source / 理由と発行元
 * @param deps - Test overrides / テスト用差し替え
 * @returns What happened / 結果
 */
export async function releaseThemeSlotByOperator(
  prisma: PrismaClient,
  taskId: number,
  request: { reason: string; source: string },
  deps: ParkReleaseDeps & { now?: () => Date } = {},
): Promise<OperatorReleaseOutcome> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { themeId: true, workflowStatus: true },
  });
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.themeId == null) return { ok: false, reason: 'not_in_slot' };
  const item = (await prisma.workflowQueueItem.findFirst({
    where: { taskId, status: { in: ['queued', 'running', 'waiting_approval'] } },
    orderBy: { id: 'desc' },
    select: { id: true, status: true, result: true },
  })) as { id: number; status: string; result: string | null } | null;
  if (!item) return { ok: false, reason: 'not_in_slot' };
  if (item.status !== 'queued') return { ok: false, reason: 'running' };
  if (isParkedResult(item.result)) return { ok: false, reason: 'already_parked' };
  // Other state in result (a CI repair admission) would be lost under the mark.
  if (item.result != null) return { ok: false, reason: 'running' };

  const now = (deps.now ?? (() => new Date()))();
  const until = new Date(now.getTime() + OPERATOR_HOLD_MS).toISOString();
  const outcome = await parkAndReleaseSlot(
    prisma,
    {
      taskId,
      themeId: task.themeId,
      itemId: item.id,
      workflowStatus: task.workflowStatus ?? 'draft',
      mark: {
        kind: 'operator',
        peerTaskIds: [],
        peerPrNumbers: [],
        files: [],
        since: now.toISOString(),
        until,
        reason: request.reason.slice(0, 300),
      },
      // A queued item only: the runner owns a running one.
      fromStatuses: ['queued'],
      expectedResult: item.result,
      actor: 'user',
      cause: OPERATOR_RELEASE_CAUSE,
      metadata: { reason: request.reason, source: request.source },
    },
    deps,
  );
  if (outcome === 'parked') return { ok: true, themeId: task.themeId, until };
  return { ok: false, reason: outcome === 'not_member' ? 'not_in_slot' : 'running' };
}
