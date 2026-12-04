/**
 * slot-gate
 *
 * The slot requirement of the pre-implementer gate (task 1574): a task of a
 * theme whose auto-run is enabled needs a theme slot and a running queue item,
 * or it is queued with its themeId and held with the reason. Also records the
 * wait of items the queue refuses to dispatch. Not responsible for selection or
 * for the parallel judgement of tasks that hold a slot (see enrolled-parallel).
 */
import { createLogger } from '../../../../../config/logger';
import type { RoleTransition, WorkflowStatus } from '../../../workflow-types';
import { holdImplementer, noOpponent, type HoldInput } from '../recheck/recheck-hold';
import { readLastHeldSignature } from '../recheck/recheck-state';
import { findCollision } from '../recheck/recheck-judge';
import {
  heldSince,
  planReader,
  type RequiredSlot,
  type SlotGateInput,
  type SlotPrisma,
} from './slot-shared';

const log = createLogger('workflow:theme-slot');

const OPEN_STATUSES = ['queued', 'running', 'waiting_approval'];

/** Leave the task with an open, theme-tagged queue item so selection and the runner see it. */
async function ensureQueued(input: SlotGateInput, themeId: number): Promise<void> {
  const { taskId, prisma } = input.ctx;
  try {
    const items = (prisma as SlotPrisma).workflowQueueItem;
    const open = await items?.findFirst?.({
      where: { taskId, status: { in: OPEN_STATUSES } },
      select: { id: true, themeId: true, status: true },
    });
    if (!open) {
      await input.d.enqueue({ taskId, themeId, priority: 50 });
      return;
    }
    if (open.themeId == null) {
      await items?.updateMany?.({ where: { id: open.id }, data: { themeId } });
    }
    if (open.status === 'waiting_approval') await input.d.syncApproval(taskId, prisma);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes('already in the queue')) {
      // Still held: the task stays selectable, so the next selection queues it.
      log.warn({ err, taskId, themeId }, '[theme-slot] could not queue the held task');
    }
  }
}

/** For the record only: which of the theme's running tasks a slotless task would collide with. */
async function describeCollision(input: SlotGateInput, themeId: number): Promise<HoldInput | null> {
  const { ctx, d, cwd } = input;
  try {
    const set = await d.readActiveSet(ctx.prisma, themeId);
    const ids = [
      ...(set.headTaskId != null ? [set.headTaskId] : []),
      ...set.companions.map((c) => c.taskId),
    ].filter((id) => id !== ctx.taskId);
    const readPlan = planReader(input);
    const rules = await import('../parallel-safety-rules');
    if (ids.length === 0) return null;
    if (rules.isEmptyPlanFileSet(rules.collectPlanFiles(await readPlan(ctx.taskId)))) return null;
    return await findCollision(
      { judge: d.judge, prisma: ctx.prisma, taskId: ctx.taskId, cwd, readPlan },
      ids.map((taskId) => ({ taskId, sameTheme: true, markAt: null })),
    );
  } catch (err) {
    log.warn({ err, taskId: ctx.taskId }, '[theme-slot] collision description failed');
    return null;
  }
}

/**
 * Require the theme slot and a running queue item.
 *
 * @param input - The evaluation / 評価対象
 * @param slot - Slot state of an enabled theme / 有効なテーマの枠の状態
 * @param markAt - Time of the task's mark, or null / 印の時刻
 * @returns The hold, or null when both are present / 保留、両方あれば null
 */
export async function guardSlotRequirements(
  input: SlotGateInput,
  slot: RequiredSlot,
  markAt: number | null,
) {
  const { ctx } = input;
  const since = markAt ?? (await heldSince(ctx.prisma, ctx.taskId));
  const hold = (h: HoldInput) => holdImplementer(ctx, since, h);
  const unreadable = () =>
    hold(noOpponent('slot_state_unreadable', 'theme slot or queue state unreadable'));

  if (slot.kind === 'unreadable') {
    if (slot.themeId != null) await ensureQueued(input, slot.themeId);
    return unreadable();
  }
  if (slot.kind === 'not_enrolled') {
    await ensureQueued(input, slot.themeId);
    const collision = await describeCollision(input, slot.themeId);
    // A missing slot is never exempt from the tenure wall, even with an opponent.
    return hold({
      ...(collision ?? noOpponent('not_enrolled', 'task holds no slot in its theme')),
      exempt: false,
      missing: 'slot',
    });
  }
  const items = (ctx.prisma as SlotPrisma).workflowQueueItem;
  if (typeof items?.findFirst !== 'function') return null;
  let running: unknown;
  try {
    running = await items.findFirst({
      where: { taskId: ctx.taskId, status: 'running' },
      select: { id: true },
    });
  } catch (err) {
    log.warn({ err, taskId: ctx.taskId }, '[theme-slot] running item read failed — holding');
    return unreadable();
  }
  if (running) return null;
  await ensureQueued(input, slot.themeId);
  return hold({
    ...noOpponent('no_running_item', 'task has no running queue item'),
    missing: 'running_item',
  });
}

/**
 * Record once why a queued item is not dispatched (tasks that reach the queue
 * without passing the gate, such as a CI repair).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param taskId - Waiting task / 待機中のタスク
 */
export async function noteAwaitingSlot(prisma: unknown, taskId: number): Promise<void> {
  try {
    const since = await heldSince(prisma, taskId);
    if ((await readLastHeldSignature(prisma, taskId, since)) != null) return;
    const task = await (
      prisma as {
        task: { findUnique: (a: unknown) => Promise<Record<string, unknown> | null> };
      }
    ).task.findUnique({ where: { id: taskId }, select: { themeId: true, workflowStatus: true } });
    await holdImplementer(
      {
        taskId,
        themeId: (task?.themeId as number | null) ?? null,
        transition: { role: 'implementer' } as RoleTransition,
        currentStatus: (task?.workflowStatus ?? 'plan_approved') as WorkflowStatus,
        prisma,
        now: () => Date.now(),
      },
      since,
      { ...noOpponent('not_enrolled', 'task holds no slot in its theme'), missing: 'slot' },
    );
  } catch (err) {
    log.warn({ err, taskId }, '[theme-slot] could not record the wait');
  }
}
