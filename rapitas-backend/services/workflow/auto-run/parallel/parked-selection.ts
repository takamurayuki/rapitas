/**
 * parked-selection
 *
 * The selection side of a parked queue item (task 1600): which candidates still
 * wait and must not take a slot, and the claim that turns a candidate whose wait
 * ended back into an ordinary queued task. Used by the head and the companion
 * selection alike (both go through selectNextTask). Not responsible for parking
 * (park-release.ts) or for judging the wait (parked-mark.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import type { ParallelRejection } from './parallel-types';
import {
  isParkedItemStillHeld,
  readParkedItems,
  unparkQueueItem,
  type ParkInputDeps,
  type ParkedItem,
} from './parked-item';
import type { ParkKind } from './parked-mark';
import { writePendingMark } from './recheck/recheck-state';

const log = createLogger('parked-selection');

/** Kinds whose claim writes the implementer re-check mark first. */
const RECHECK_ON_CLAIM: ReadonlyArray<ParkKind> = ['recheck', 'operator', 'approval', 'decision'];

/** Rejection reason of a candidate whose parked wait still holds. */
export const PARKED_STILL_HELD = 'parked_still_held';
/** Rejection reason when another selector unparked the candidate first, or the claim failed. */
export const PARKED_CLAIM_LOST = 'parked_claim_lost';
/** Rejection reason when the parked items could not be read. */
export const PARKED_READ_FAILED = 'parked_read_failed';

/** Parked candidates split by whether their wait still holds. */
export interface ParkedGate {
  /** Rejections of the candidates that still wait. / まだ待つ候補 */
  held: ParallelRejection[];
  /** Parked items whose wait ended, by task id; claimed only when chosen. / 待機が解けた候補 */
  released: Map<number, ParkedItem>;
}

/** Collaborators, injectable for tests. */
export interface ParkedSelectionDeps extends ParkInputDeps {
  writeRecheckMark?: (input: {
    taskId: number;
    themeId: number;
    workflowStatus: string | null;
  }) => Promise<void>;
}

/**
 * Read the parked items of the candidates and judge each wait. A client without
 * the queue model (older test doubles) has no parked items.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme being selected for; parked items carry its id / 選定中のテーマ
 * @param taskIds - Candidate task ids / 候補
 * @param deps - Test overrides / テスト用差し替え
 * @returns Held rejections and released items / 判定結果
 * @throws {Error} When the parked items cannot be read / 待機項目が読めないとき
 */
export async function readParkedGate(
  prisma: PrismaClient,
  themeId: number,
  taskIds: number[],
  deps: ParkedSelectionDeps = {},
): Promise<ParkedGate> {
  const gate: ParkedGate = { held: [], released: new Map() };
  const model = (prisma as { workflowQueueItem?: { findMany?: unknown } }).workflowQueueItem;
  if (typeof model?.findMany !== 'function') return gate;
  const items = await readParkedItems(prisma, taskIds, themeId);
  for (const item of items) {
    if (await isParkedItemStillHeld(prisma, item, deps)) {
      gate.held.push({
        taskId: item.taskId,
        reason: PARKED_STILL_HELD,
        detail: `${item.mark.kind}: ${item.mark.reason}`.slice(0, 200),
      });
    } else {
      gate.released.set(item.taskId, item);
    }
  }
  return gate;
}

/**
 * Claim a chosen candidate whose wait ended: write the re-check mark first (so a
 * restart between the two never lets it skip the re-check), then clear the
 * parked mark with a compare-and-set. Only a claim that cleared the mark may
 * take the slot.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - The released parked item / 待機が解けた項目
 * @param workflowStatus - The task's workflowStatus, recorded unchanged / 現在の状態
 * @param deps - Test overrides / テスト用差し替え
 * @returns True when this call cleared the mark / 取得できたら true
 */
export async function claimReleasedParked(
  prisma: PrismaClient,
  item: ParkedItem,
  workflowStatus: string | null,
  deps: ParkedSelectionDeps = {},
): Promise<boolean> {
  try {
    // A recheck, operator, approval or decision wait resumes through the implementer re-check;
    // overlap and dependency waits are re-judged by the guards that run before every implementer.
    // NOTE: approval (task 1736 d3) and decision (task 1595) are long human waits — the task may
    // now overlap a newly started one.
    if (RECHECK_ON_CLAIM.includes(item.mark.kind) && item.themeId != null) {
      const write = deps.writeRecheckMark ?? ((input) => writePendingMark(prisma, input));
      await write({ taskId: item.taskId, themeId: item.themeId, workflowStatus });
    }
    return await unparkQueueItem(prisma, item);
  } catch (err) {
    log.warn({ err, taskId: item.taskId }, '[parked-selection] claim failed — not selected');
    return false;
  }
}
