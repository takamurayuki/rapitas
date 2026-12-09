/**
 * ci-repair-round / settle
 *
 * Closes open CI-repair rounds whose cause was outside the code (task 1747):
 * required checks green on the PR head, and the head is the verified commit or
 * that commit with only the base branch merged in. Closing writes
 * `ci_repair_settled` (the evidence), a fresh merge hold and the cancellation
 * of the queued repair item in ONE transaction; the watcher's ordinary merge
 * path then decides the merge. Not responsible for merging or for operator
 * closes (#1751).
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { INVALIDATING_CAUSES } from './head-unchanged';
import { latestFailedChecks, readCiRepairRound, type RoundDb } from './round-state';
import { defaultSettleProbe, readLive, type LiveReads, type SettleProbe } from './settle-git';
import {
  isBusyQueueItem,
  isRepairQueueItem,
  judgeSettle,
  judgeSettlePrecondition,
  parseSettleMeta,
  pickVerifiedHead,
  type SettleEvidence,
  type SettleTaskState,
  type VerifiedHead,
} from './settle-judge';

export type { SettleProbe } from './settle-git';

const log = createLogger('workflow:ci-repair-settle');

/** WorkflowTransition.cause recording that a CI-repair round was closed, with its evidence. */
export const CI_REPAIR_SETTLED_CAUSE = 'ci_repair_settled';
/** ActivityLog.action recording why an open round was not closed (decision D4). */
export const SETTLE_REFUSED_ACTION = 'ci_repair_settle_refused';

// NOTE: Literal instead of awaiting-ci's constant: that module is mocked partially by the
// watcher's tests. Keep in sync with AWAITING_REQUIRED_MERGE_CAUSE.
const AWAITING_MERGE_CAUSE = 'verify_awaiting_required_merge';
const RUNNING_ITEM_STATUSES = ['running', 'waiting_approval'];
/** AgentExecution statuses that mean an agent may still write to the task. */
const ACTIVE_EXECUTION_STATUSES = ['pending', 'running', 'waiting_for_input', 'interrupted'];

const LOOKBACK_MS = 14 * 24 * 60 * 60_000;
/** gh API economy: at most this many rounds judged per tick. */
const MAX_PER_TICK = 10;
const COOLDOWN_MS = 5 * 60_000;

let probeOverride: SettleProbe | null = null;
/** taskId → last judged epoch ms. In memory: a restart judges once more. */
const lastJudgedAt = new Map<number, number>();

/**
 * Test-only: replace the git / gh reads; never called on the production path.
 *
 * @param p - Probe, or null to restore the real reads / 差し替える読み取り
 */
export function __setSettleProbeForTests(p: SettleProbe | null): void {
  probeOverride = p;
}

/** Test-only: forget the per-task cooldown. / テスト用に間隔の記録を消す */
export function __resetSettleCooldowns(): void {
  lastJudgedAt.clear();
}

type BusyDb = Pick<typeof prisma, 'workflowQueueItem' | 'agentExecution'>;

/** Busy queue items plus unfinished agent executions; throws when unreadable. */
async function countBusy(db: BusyDb, taskId: number): Promise<number> {
  const running = await db.workflowQueueItem.findMany({
    where: { taskId, status: { in: RUNNING_ITEM_STATUSES } },
    select: { currentPhase: true, result: true },
  });
  const agents = await db.agentExecution.count({
    where: { status: { in: ACTIVE_EXECUTION_STATUSES }, session: { config: { taskId } } },
  });
  return running.filter(isBusyQueueItem).length + agents;
}

/** The verified head, plus the task's transition count re-read before the write. */
type Verified = VerifiedHead & { count: number; failedChecks: string[] };
async function readVerified(taskId: number): Promise<Verified | null> {
  try {
    // NOTE: Counted BEFORE the rows: a row landing in between is then in `rows` or makes the
    // re-read count differ (records_changed); never judged-on-without-counting.
    const count = await prisma.workflowTransition.count({ where: { taskId } });
    const rows = await prisma.workflowTransition.findMany({
      where: {
        taskId,
        cause: { in: ['ci_repair', 'verify_passed_awaiting_ci', ...INVALIDATING_CAUSES.keys()] },
      },
      orderBy: { createdAt: 'desc' },
      // id orders rows written in the same instant (pickVerifiedHead).
      select: { id: true, cause: true, createdAt: true, metadata: true },
    });
    const repairAt = rows.find((r) => r.cause === 'ci_repair')?.createdAt;
    const commit = repairAt
      ? await prisma.activityLog.findFirst({
          where: { taskId, action: 'auto_commit_created', createdAt: { lt: repairAt } },
          orderBy: { createdAt: 'desc' },
          select: { metadata: true, createdAt: true },
        })
      : null;
    const failedChecks = latestFailedChecks(rows);
    return { ...pickVerifiedHead(rows, commit, INVALIDATING_CAUSES), count, failedChecks };
  } catch {
    return null;
  }
}

/** Write the refusal once per task, reason and head (decision D4: leave it to a person). */
async function recordRefusal(taskId: number, reason: string, prHead: string | null): Promise<void> {
  try {
    const last = await prisma.activityLog.findFirst({
      where: { taskId, action: SETTLE_REFUSED_ACTION },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    const meta = parseSettleMeta(last?.metadata);
    if (last && meta.reason === reason && (meta.prHead ?? null) === prHead) return;
    await prisma.activityLog.create({
      data: { taskId, action: SETTLE_REFUSED_ACTION, metadata: JSON.stringify({ reason, prHead }) },
    });
    log.warn({ taskId, reason, prHead }, '[ci-repair-settle] Open CI-repair round not closed');
  } catch (err) {
    log.warn({ err, taskId }, '[ci-repair-settle] Refusal record failed');
  }
}

/** Thrown inside the transaction to roll every write back; the message is the reason. */
class SettleAbort extends Error {}

interface SettleWrite {
  taskId: number;
  task: SettleTaskState;
  evidence: SettleEvidence & Record<string, unknown>;
}

/**
 * The settle row, the merge hold and the cancelled repair items, all or nothing.
 * The task CAS uses what was read, so a dispatch, an exclusion or a halt landing
 * since then rolls everything back.
 */
async function writeSettle({ taskId, task, evidence }: SettleWrite): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const cas = await tx.task.updateMany({
      where: {
        id: taskId,
        status: task.status,
        workflowStatus: task.workflowStatus,
        autoRunExcluded: false,
        haltReason: null,
        workflowDisabled: false,
      },
      data: { status: 'in-progress', workflowStatus: 'verify_done', updatedAt: new Date() },
    });
    if (cas.count !== 1) throw new SettleAbort('task_changed');
    const round = await readCiRepairRound(taskId, tx as unknown as RoundDb);
    if (!round?.inRound) throw new SettleAbort('round_already_closed'); // another caller won
    if ((await countBusy(tx, taskId)) > 0) throw new SettleAbort('agent_active');
    const queued = await tx.workflowQueueItem.findMany({
      where: { taskId, status: 'queued' },
      select: { id: true, priority: true, result: true },
    });
    const cancelled: number[] = [];
    for (const item of queued.filter(isRepairQueueItem)) {
      const res = await tx.workflowQueueItem.updateMany({
        where: { id: item.id, status: 'queued' },
        data: { status: 'cancelled', completedAt: new Date(), errorMessage: 'ci repair settled' },
      });
      if (res.count !== 1) throw new SettleAbort('queue_changed');
      cancelled.push(item.id);
    }
    const row = { taskId, toStatus: 'verify_done', actor: 'system', phase: 'verify' };
    await tx.workflowTransition.create({
      data: {
        ...row,
        fromStatus: task.workflowStatus,
        cause: CI_REPAIR_SETTLED_CAUSE,
        metadata: JSON.stringify({ ...evidence, cancelledQueueItemIds: cancelled }),
      },
    });
    // Written after the settle row so the round reads as closed (round-state compares with `>`).
    await tx.workflowTransition.create({
      data: {
        ...row,
        fromStatus: 'verify_done',
        cause: AWAITING_MERGE_CAUSE,
        metadata: JSON.stringify({ source: CI_REPAIR_SETTLED_CAUSE, settledHead: evidence.prHead }),
      },
    });
  });
}

/**
 * Judge one task whose round is open, and close it when every condition holds.
 * DB-only conditions come first so a refused round spawns no git / gh.
 *
 * @returns The reason it stayed open, or null when it was closed / 閉じなかった理由、閉じたら null
 */
export async function settleOne(
  taskId: number,
  failedHead: string | null,
  p: SettleProbe,
): Promise<{ reason: string; prHead: string | null } | null> {
  const task = await prisma.task
    .findUnique({
      where: { id: taskId },
      select: {
        status: true,
        workflowStatus: true,
        autoRunExcluded: true,
        haltReason: true,
        workflowDisabled: true,
      },
    })
    .catch(() => null);
  const verified = await readVerified(taskId);
  const db = {
    task,
    activeWork: await countBusy(prisma, taskId).catch(() => null),
    inRound: true,
    verifiedHead: verified?.head ?? null,
    invalidatedBy: verified?.invalidatedBy ?? null,
  };
  const pre = judgeSettlePrecondition(db);
  if (pre || !task || !verified?.head) return { reason: pre ?? 'status_ineligible', prHead: null };
  const target = await p.resolveTarget(taskId);
  if (!target) return { reason: 'target_unresolved', prHead: null };
  const live: LiveReads = await readLive(p, target, verified.head);
  const decision = judgeSettle({ ...db, ...live, failedChecks: verified.failedChecks });
  if (!decision.settle) return { reason: decision.reason, prHead: live.prHead };
  // Re-read right before the write: a push or a new record since the reads withholds it.
  const prHead = decision.evidence.prHead;
  if ((await p.readPrHead(target.cwd, target.prNumber)) !== prHead) {
    return { reason: 'head_moved_during_read', prHead };
  }
  if ((await readVerified(taskId))?.count !== verified.count) {
    return { reason: 'records_changed', prHead };
  }
  const evidence = {
    ...decision.evidence,
    failedHead,
    verifiedHeadSource: verified.source,
    mergeCommits: live.mergeCommits,
    fromStatus: task.workflowStatus,
  };
  try {
    await writeSettle({ taskId, task, evidence });
  } catch (err) {
    if (err instanceof SettleAbort) return { reason: err.message, prHead };
    log.warn({ err, taskId }, '[ci-repair-settle] Settle write failed');
    return { reason: 'write_failed', prHead };
  }
  log.info(
    { taskId, prHead, relation: evidence.relation },
    '[ci-repair-settle] CI-repair round settled — back to the merge path',
  );
  return null;
}

/**
 * One pass over tasks with an open CI-repair round (watcher tick). Never throws.
 *
 * @param probe - git / gh reads (default: the real ones, or the test override) / 読み取りの依存
 * @returns Task ids whose round was closed / 閉じたタスクID
 */
export async function settleCiRepairRounds(probe?: SettleProbe): Promise<number[]> {
  const settled: number[] = [];
  try {
    const recent = await prisma.workflowTransition.findMany({
      where: { cause: 'ci_repair', createdAt: { gte: new Date(Date.now() - LOOKBACK_MS) } },
      orderBy: { createdAt: 'desc' },
      select: { taskId: true },
    });
    let judged = 0;
    let p: SettleProbe | null = probe ?? probeOverride;
    for (const taskId of new Set(recent.map((r) => r.taskId))) {
      if (judged >= MAX_PER_TICK) break;
      if (Date.now() - (lastJudgedAt.get(taskId) ?? 0) < COOLDOWN_MS) continue;
      const round = await readCiRepairRound(taskId, prisma as unknown as RoundDb);
      if (!round?.inRound) continue;
      judged++;
      lastJudgedAt.set(taskId, Date.now());
      p ??= await defaultSettleProbe();
      try {
        const refused = await settleOne(taskId, round.failedHeadSha, p);
        if (refused) await recordRefusal(taskId, refused.reason, refused.prHead);
        else settled.push(taskId);
      } catch (err) {
        log.warn({ err, taskId }, '[ci-repair-settle] Settle judgement failed');
      }
    }
  } catch (err) {
    log.warn({ err }, '[ci-repair-settle] Settle pass failed');
  }
  return settled;
}
