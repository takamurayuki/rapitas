/**
 * ci-repair-stale-reservation
 *
 * Re-reads the PR of a CI repair that gave its slot back, before it is released
 * and again before it is claimed (task 1877), and applies the verdict of
 * ci-repair-stale-judge.ts: run it, wait without a slot, close the round, or drop
 * the reservation and block the task for a person. Not responsible for parking a
 * held repair (workflow-runner-hold-result.ts).
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import {
  latestFailedChecks,
  readCiRepairRound,
  type RoundDb,
} from '../../ci-repair-round/round-state';
import { settleOne } from '../../ci-repair-round/settle';
import {
  defaultSettleProbe,
  parseSettleGates,
  type SettleProbe,
} from '../../ci-repair-round/settle-git';
import { hasCapacity, readCapacity } from './ci-repair-admission';
import { replaceableReservation } from './ci-repair-handoff';
import {
  classifySettleRefusal,
  judgeStaleLive,
  judgeStaleRecords,
  type StaleVerdict,
} from './ci-repair-stale-judge';
import {
  cancelItem,
  giveSlotBack,
  handOver,
  returnedEntry,
  waitWithoutSlot,
  type ReturnedItem,
} from './ci-repair-stale-apply';

const log = createLogger('ci-repair-stale-reservation');

/** An unconfirmable reservation goes to a person after this, so it never waits forever. */
const UNCONFIRMED_LIMIT_MS = 60 * 60_000;

/** git / GitHub reads — injectable so tests never reach GitHub. */
export interface StaleProbe extends SettleProbe {
  readPrState(cwd: string, prNumber: number): Promise<string | null>;
}

let probeOverride: StaleProbe | null = null;

/**
 * Test-only: replace the git / GitHub reads; never called on the production path.
 *
 * @param probe - Probe, or null to restore the real reads / 差し替える読み取り
 */
export function __setStaleProbeForTests(probe: StaleProbe | null): void {
  probeOverride = probe;
}

async function defaultProbe(): Promise<StaleProbe> {
  const [settle, checks] = await Promise.all([
    defaultSettleProbe(),
    import('../../auto-merge-checks'),
  ]);
  return { ...settle, readPrState: (cwd, pr) => checks.readPrState(cwd, pr) };
}

async function readTask(prisma: PrismaClient, taskId: number) {
  return prisma.task.findUnique({
    where: { id: taskId },
    select: {
      status: true,
      workflowStatus: true,
      updatedAt: true,
      githubPrId: true,
      haltReason: true,
    },
  });
}
type TaskRead = NonNullable<Awaited<ReturnType<typeof readTask>>>;

async function judge(
  prisma: PrismaClient,
  taskId: number,
  task: TaskRead,
  isAdmission: boolean,
): Promise<StaleVerdict> {
  const prNumber = task.githubPrId;
  // Scoped by the task link, not by prNumber (unique only within one repository).
  const rowsOfTask =
    prNumber == null
      ? []
      : await prisma.gitHubPullRequest.findMany({
          where: { linkedTaskId: taskId },
          orderBy: { updatedAt: 'desc' },
          select: { prNumber: true, state: true },
        });
  const linked = rowsOfTask.find((row) => row.prNumber === prNumber);
  const round = await readCiRepairRound(taskId, prisma as unknown as RoundDb);
  const early = judgeStaleRecords({
    prNumber,
    dbPrState: linked?.state.toLowerCase() ?? null,
    round,
    isAdmission,
    workflowStatus: task.workflowStatus,
  });
  if (early || prNumber == null) return early ?? 'proceed';
  const probe = probeOverride ?? (await defaultProbe());
  const target = await probe.resolveTarget(taskId);
  if (!target) return 'wait';
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: 'ci_repair' },
    select: { id: true, cause: true, createdAt: true, metadata: true },
  });
  const prState = await probe.readPrState(target.cwd, prNumber);
  const head = prState === 'open' ? await probe.readPrHead(target.cwd, prNumber) : null;
  const checks = head ? await probe.readChecks(target.cwd, prNumber) : null;
  const verdict = judgeStaleLive({
    prState,
    head,
    headAfterChecks: head ? await probe.readPrHead(target.cwd, prNumber) : null,
    checks,
    gates: parseSettleGates(probe.readGatesText()),
    failedChecks: latestFailedChecks(rows),
    failedHeadSha: round?.failedHeadSha ?? null,
    pushedSha: round?.publish?.pushedSha ?? null,
  });
  if (verdict !== 'try_settle') return verdict;
  const refused = await settleOne(taskId, round?.failedHeadSha ?? null, probe);
  // Closed: the round's own record is written; only a continuation item may remain.
  return refused ? classifySettleRefusal(refused.reason) : 'round_closed';
}

/**
 * Check a returned reservation and apply the verdict.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param item - Queued item as read / 読んだ待ち項目
 * @returns The item's `result` when it may run, else null / 実行できる場合は保存値、できなければ null
 * @throws When the task or the records cannot be read or written / 読み書きに失敗したとき
 */
export async function checkReturnedRepair(
  prisma: PrismaClient,
  item: ReturnedItem,
): Promise<{ result: string | null } | null> {
  const found = returnedEntry(item.result);
  if (!found) return { result: item.result };
  const task = await readTask(prisma, item.taskId);
  if (!task) return null;
  const verdict = await judge(prisma, item.taskId, task, found.key === 'ciRepairAdmission');
  const now = new Date();
  if (verdict === 'proceed') {
    if (!found.entry.staleWaitSince) return { result: item.result };
    const entry = { ...found.entry };
    delete entry.staleWaitSince;
    // Spreading over the stored object keeps the parked mark, if any, as the first key.
    const stored = JSON.parse(item.result!) as Record<string, unknown>;
    const result = JSON.stringify({ ...stored, [found.key]: entry });
    const res = await prisma.workflowQueueItem.updateMany({
      where: { id: item.id, status: 'queued', result: item.result },
      data: { result },
    });
    return res.count === 1 ? { result } : null;
  }
  if (verdict === 'round_closed') {
    await cancelItem(prisma, item, 'ci repair round already closed');
    await giveSlotBack(prisma, item);
  } else if (verdict === 'merged' || verdict === 'head_changed') {
    await handOver(prisma, item, task, verdict);
  } else {
    const since = found.entry.staleWaitSince;
    if (since && now.getTime() - Date.parse(since) >= UNCONFIRMED_LIMIT_MS) {
      await handOver(prisma, item, task, 'unconfirmed');
    } else {
      await waitWithoutSlot(prisma, item, task.githubPrId, found, now);
    }
  }
  return null;
}

/**
 * The queue claim's entry: a returned reservation is claimed only while its PR
 * still needs it. Without a free slot nothing is read — it cannot start anyway.
 * Never throws; a failed check refuses this pass.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param itemId - Candidate queue item / 候補の項目
 * @returns True when the claim may proceed / 取得してよければ true
 */
export async function mayClaimReturnedRepair(
  prisma: PrismaClient,
  itemId: number,
): Promise<boolean> {
  try {
    const item = await prisma.workflowQueueItem.findUnique({
      where: { id: itemId },
      select: { id: true, taskId: true, themeId: true, status: true, result: true },
    });
    if (!item || item.status !== 'queued' || item.themeId == null) return false;
    if (!returnedEntry(item.result)) return true;
    const capacity = await prisma.$transaction((tx) => readCapacity(tx, item.themeId!));
    // No capacity at all (theme paused or stopped) refuses a repair claim too.
    if (
      !capacity ||
      (!hasCapacity(capacity, item.taskId) && !replaceableReservation(capacity, item.taskId))
    )
      return false;
    return (await checkReturnedRepair(prisma, item)) !== null;
  } catch (err) {
    log.warn({ err, itemId }, '[ci-repair-stale] check failed — not claimed this pass');
    return false;
  }
}
