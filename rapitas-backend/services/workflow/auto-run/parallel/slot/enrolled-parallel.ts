/**
 * enrolled-parallel
 *
 * The parallel judgement of a task that holds a slot but carries no re-check
 * mark (task 1574): it is compared with the tasks that got their slot before it
 * and with anyone already implementing. Not responsible for the slot
 * requirement itself or for the marked companions' re-check.
 */
import { createLogger } from '../../../../../config/logger';
import type { ThemeActiveSet } from '../parallel-types';
import type { PeerActiveTask } from '../repository-peers';
import { noteContradiction, readNoRepoChange } from '../no-repo-change';
import { HANG_BACKSTOP_HEARTBEAT_MS } from '../../auto-run-liveness';
import {
  holdImplementer,
  noOpponent,
  type HoldContext,
  type HoldInput,
} from '../recheck/recheck-hold';
import {
  RECHECK_PASSED_CAUSE,
  clearRecheckHold,
  readLastHeldSignature,
  readRecheckMark,
} from '../recheck/recheck-state';
import type { RecheckOpponent } from '../recheck/recheck-opponents';
import { findCollision } from '../recheck/recheck-judge';
import {
  heldSince,
  planReader,
  type RequiredSlot,
  type SlotGateInput,
  type SlotPrisma,
} from './slot-shared';

const log = createLogger('workflow:theme-slot');

/** Tasks among `ids` whose implementer execution is alive right now. */
async function runningImplementers(prisma: unknown, ids: number[]): Promise<number[]> {
  const model = (prisma as SlotPrisma).agentExecution;
  if (ids.length === 0 || typeof model?.findMany !== 'function') return [];
  const fresh = new Date(Date.now() - HANG_BACKSTOP_HEARTBEAT_MS);
  const rows = await model.findMany({
    where: {
      status: { in: ['pending', 'running'] },
      session: { mode: 'workflow-implementer', config: { taskId: { in: ids } } },
      OR: [{ heartbeatAt: { gte: fresh } }, { heartbeatAt: null, createdAt: { gte: fresh } }],
    },
    select: { session: { select: { config: { select: { taskId: true } } } } },
  });
  const found = new Set(rows.map((r) => r.session?.config?.taskId));
  return ids.filter((id) => found.has(id));
}

/**
 * Who an enrolled, unmarked task waits on: the unmarked members that got their
 * slot before it, plus anyone (member or repository peer) already implementing.
 * Waits only point to earlier or already-implementing tasks, so two held tasks
 * never wait on each other. Returns null when the freshly read set no longer
 * holds the task (its slot was lost after the enrolment check).
 */
async function unmarkedOpponents(
  input: SlotGateInput,
  slot: Extract<RequiredSlot, { kind: 'enrolled' }>,
  set: ThemeActiveSet,
): Promise<RecheckOpponent[] | null> {
  const { ctx, d } = input;
  const self = [ctx.taskId, slot.parentId];
  const order = [
    ...(set.headTaskId != null ? [set.headTaskId] : []),
    ...set.companions.map((c) => c.taskId),
  ];
  const position = order.findIndex((id) => self.includes(id));
  if (position < 0) return null;
  const earlier = order.slice(0, position);
  const out = new Map<number, RecheckOpponent>();
  for (const taskId of earlier) {
    // A marked task compares itself against this one later; waiting on it would be circular.
    const mark = await readRecheckMark(ctx.prisma, taskId).catch(() => null);
    if (!mark?.pending) out.set(taskId, { taskId, sameTheme: true, markAt: null });
  }
  // NOTE: no catch — an unreadable peer list is not "no peers"; the caller holds on the throw.
  const peers: PeerActiveTask[] = await d.loadPeers(ctx.prisma, slot.themeId);
  const others = order.filter((id) => !self.includes(id));
  const peerIds = peers.map((p) => p.taskId).filter((id) => !self.includes(id));
  for (const taskId of await runningImplementers(ctx.prisma, [...others, ...peerIds])) {
    out.set(taskId, { taskId, sameTheme: others.includes(taskId), markAt: null });
  }
  return [...out.values()];
}

/** Close the current hold so the next one is recorded again. */
async function recordPassedAfterHold(ctx: HoldContext, compared: number[]): Promise<void> {
  const { taskId, prisma } = ctx;
  clearRecheckHold(taskId);
  try {
    const since = await heldSince(prisma, taskId);
    if ((await readLastHeldSignature(prisma, taskId, since)) == null) return;
    await (prisma as SlotPrisma).workflowTransition?.create?.({
      data: {
        taskId,
        fromStatus: ctx.currentStatus,
        toStatus: ctx.currentStatus,
        actor: 'system',
        cause: RECHECK_PASSED_CAUSE,
        metadata: JSON.stringify({ comparedTaskIds: compared }),
      },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[theme-slot] passed row write failed');
  }
}

/**
 * Pair judgement for an enrolled task without a re-check mark.
 *
 * @param input - The evaluation / 評価対象
 * @param slot - Enrolled slot state / 在籍している枠の状態
 * @returns The hold, or null to start the implementer / 保留、通すなら null
 */
export async function guardEnrolledParallel(
  input: SlotGateInput,
  slot: Extract<RequiredSlot, { kind: 'enrolled' }>,
) {
  const { ctx, d, cwd } = input;
  const hold = async (h: HoldInput) =>
    holdImplementer(ctx, await heldSince(ctx.prisma, ctx.taskId), h);
  let opponents: RecheckOpponent[] | null;
  try {
    const set = await d.readActiveSet(ctx.prisma, slot.themeId);
    if (!set.readable && set.headTaskId !== ctx.taskId) {
      return hold(noOpponent('active_set_unreadable', 'theme running set unreadable'));
    }
    opponents = await unmarkedOpponents(input, slot, set);
    if (opponents === null) {
      return hold({
        ...noOpponent('not_enrolled', 'task lost its slot in its theme'),
        missing: 'slot',
      });
    }
  } catch (err) {
    log.warn({ err, taskId: ctx.taskId }, '[theme-slot] opponent read failed — holding');
    return hold(noOpponent('slot_state_unreadable', 'running tasks unreadable'));
  }
  if (opponents.length > 0) {
    const readPlan = planReader(input);
    const rules = await import('../parallel-safety-rules');
    const candPlan = await readPlan(ctx.taskId);
    const { exempt, conflict } = readNoRepoChange(candPlan);
    // A declared no-change plan is still judged below: stated dependencies hold it.
    if (!exempt && rules.isEmptyPlanFileSet(rules.collectPlanFiles(candPlan))) {
      const missing = noOpponent('candidate_files_missing', 'no planned files to compare');
      missing.comparedTaskIds = opponents.map((o) => o.taskId);
      return hold(noteContradiction(missing, conflict));
    }
    const collision = await findCollision(
      { judge: d.judge, prisma: ctx.prisma, taskId: ctx.taskId, cwd, readPlan },
      opponents,
    );
    if (collision) return hold(noteContradiction(collision, conflict));
  }
  await recordPassedAfterHold(
    ctx,
    opponents.map((o) => o.taskId),
  );
  return null;
}
