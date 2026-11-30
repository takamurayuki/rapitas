/**
 * slot-shared
 *
 * Types and small readers both halves of the slot gate use (task 1574): the
 * evaluation input, the client view, where the current hold began and the
 * mode-aware plan reader. Not responsible for deciding anything.
 */
import { RECHECK_PASSED_CAUSE } from '../recheck/recheck-state';
import { createModeAwareReader } from '../recheck/recheck-opponents';
import type { HoldContext } from '../recheck/recheck-hold';
import type { RecheckGateDeps } from '../recheck/recheck-gate';
import type { ThemeSlotState } from './theme-slot-policy';

/** Slot state the gate acts on. */
export type RequiredSlot = Exclude<ThemeSlotState, { kind: 'not_required' }>;

/** One gate evaluation. */
export interface SlotGateInput {
  ctx: HoldContext;
  d: RecheckGateDeps;
  cwd: string | null;
  workflowMode: string | null;
}

/** Queue item fields the gate reads. */
export type Item = { id: number; themeId: number | null; status: string };
/** Loose view of the client delegates the gate touches. */
export type SlotPrisma = {
  workflowQueueItem?: {
    findFirst?: (args: unknown) => Promise<Item | null>;
    updateMany?: (args: unknown) => Promise<unknown>;
  };
  agentExecution?: {
    findMany?: (
      args: unknown,
    ) => Promise<Array<{ session?: { config?: { taskId?: number | null } | null } | null }>>;
  };
  workflowTransition?: {
    findFirst?: (args: unknown) => Promise<{ createdAt?: Date } | null>;
    create?: (args: unknown) => Promise<unknown>;
  };
};

/**
 * Time from which held rows belong to the current hold: just after the newest
 * passed row, or null when there is none or it cannot be read.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @returns Epoch ms or null / 起点(ms)
 */
export async function heldSince(prisma: unknown, taskId: number): Promise<number | null> {
  try {
    const row = await (prisma as SlotPrisma).workflowTransition?.findFirst?.({
      where: { taskId, cause: RECHECK_PASSED_CAUSE },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { cause: true, createdAt: true },
    });
    return row?.createdAt ? row.createdAt.getTime() + 1 : null;
  } catch {
    return null;
  }
}

/**
 * Mode-aware plan reader for one evaluation.
 *
 * @param input - The evaluation / 評価対象
 * @returns Memoized reader / 計画の読み取り
 */
export function planReader(input: SlotGateInput) {
  const { d, ctx } = input;
  return createModeAwareReader(
    { readMode: (id) => d.readMode(ctx.prisma, id), readArtifact: d.readArtifact },
    { [ctx.taskId]: input.workflowMode },
  );
}
