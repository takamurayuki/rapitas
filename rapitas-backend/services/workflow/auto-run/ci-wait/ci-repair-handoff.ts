/** CI 修正と、枠を譲った項目の永続状態。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Prisma, WorkflowQueueItem } from '../../../../generated/prisma-postgres';
import type { AgentOrchestrator } from '../../../agents/agent-orchestrator';
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability';
import type { Capacity } from './ci-repair-admission';
import { reportRepairResumed } from './ci-repair-notify';
import type { ItemClaim } from '../../workflow-runner.types';
import {
  reservationMembers,
  writeThemeReservation,
} from '../parallel/theme-active-set-reservation';
import { isRepairHeldByDependency } from '../parallel/slot/dependency-wait';

export type RepairAdmission = {
  transitionId: number;
  attempt: number;
  state: 'pending' | 'active';
  victimItemId?: number;
  requestedAt?: string;
  waitReasons?: string[];
};

export type SavedWorktree = { path: string; branch: string } | null;

export type RepairYield = {
  repairItemId: number;
  victimItemId: number;
  transitionId: number;
  requestedAt: string;
  state: 'parked' | 'resuming';
  phase: string;
  worktree: SavedWorktree;
};

export function readQueueResult(result: string | null): Record<string, unknown> {
  if (!result) return {};
  const parsed: unknown = JSON.parse(result);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

export function admissionOf(item: Pick<WorkflowQueueItem, 'result'>): RepairAdmission | undefined {
  const entry = readQueueResult(item.result).ciRepairAdmission as RepairAdmission | undefined;
  if (
    entry &&
    Number.isSafeInteger(entry.transitionId) &&
    Number.isSafeInteger(entry.attempt) &&
    (entry.state === 'pending' || entry.state === 'active')
  )
    return entry;
}

export function yieldOf(item: Pick<WorkflowQueueItem, 'id' | 'result'>): RepairYield | undefined {
  const entry = readQueueResult(item.result).ciRepairYield as RepairYield | undefined;
  if (
    entry &&
    entry.victimItemId === item.id &&
    Number.isSafeInteger(entry.repairItemId) &&
    typeof entry.phase === 'string' &&
    (entry.state === 'parked' || entry.state === 'resuming') &&
    (entry.worktree === null ||
      (typeof entry.worktree?.path === 'string' && typeof entry.worktree?.branch === 'string'))
  )
    return entry;
}

export function withQueueResult(item: Pick<WorkflowQueueItem, 'result'>, data: object): string {
  return JSON.stringify({ ...readQueueResult(item.result), ...data });
}

export function isOpenItem(item: { status: string }): boolean {
  return ['queued', 'running', 'waiting_approval'].includes(item.status);
}

export function logRepairWaiting(
  repair: WorkflowQueueItem,
  wait: {
    event: 'ci_repair.waiting_for_boundary' | 'theme.ci_repair_waiting_global_slot';
    victim?: WorkflowQueueItem;
  },
  phase = wait.victim?.currentPhase,
): void {
  logCycleEvent(wait.event, {
    theme: repair.themeId ?? undefined,
    task: repair.taskId,
    repairItemId: repair.id,
    victimItemId: wait.victim?.id,
    phase,
  });
}

/** 修正の実装担当が終わるまでは、対応する B の取得を保留する。 */
export async function canResumeYield(
  tx: Prisma.TransactionClient,
  entry: RepairYield,
): Promise<boolean> {
  const repair = await tx.workflowQueueItem.findUnique({ where: { id: entry.repairItemId } });
  if (!repair) return false;
  // A repair waiting on a prerequisite (maybe this very task) must not hold the yielder.
  if (!isOpenItem(repair) || (await isRepairHeldByDependency(tx, repair))) return true;
  const admission = admissionOf(repair);
  if (admission) return admission.transitionId !== entry.transitionId;
  const continuation = readQueueResult(repair.result).ciRepairContinuation as
    | { transitionId?: number }
    | undefined;
  return continuation?.transitionId === entry.transitionId;
}

type ResumedPhase = {
  claim: ItemClaim;
  taskId: number;
  themeId: number;
  entry: RepairYield;
  removeListener?: () => void;
  recorded?: Promise<void>;
};
export const resumedPhase = new AsyncLocalStorage<ResumedPhase>();

export const ownedPhase = new AsyncLocalStorage<{ claim: ItemClaim; taskId: number }>();

const log = createLogger('ci-repair-handoff');
const git = promisify(execFile);

/** 保存する実パスと Git の現在ブランチ。消失や detached HEAD は例外で区別する。 */
export async function identifyWorktree(path: string): Promise<NonNullable<SavedWorktree>> {
  const resolved = await realpath(path);
  const { stdout } = await git('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd: resolved,
    encoding: 'utf8',
    timeout: 5_000,
  });
  const branch = stdout.trim();
  if (!branch) throw new Error('作業ツリーのブランチを確認できません');
  return { path: resolved, branch };
}

export async function readDedicatedWorktree(
  db: Pick<Prisma.TransactionClient, 'agentSession'>,
  taskId: number,
) {
  const session = await db.agentSession.findFirst({
    where: { config: { taskId }, worktreePath: { not: null } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { worktreePath: true },
  });
  return session?.worktreePath ? identifyWorktree(session.worktreePath) : null;
}

export async function verifyResumeLocation(
  db: Pick<Prisma.TransactionClient, 'agentSession' | 'workflowQueueItem'>,
  resume: ResumedPhase,
  phase: string | null | undefined,
) {
  const { claim, entry, taskId } = resume;
  const item = await db.workflowQueueItem.findUnique({ where: { id: claim.itemId } });
  if (
    item?.status !== 'running' ||
    item.taskId !== taskId ||
    item.startedAt?.getTime() !== claim.claimedAt?.getTime() ||
    yieldOf(item)?.state !== 'resuming' ||
    entry.phase !== (phase ?? 'draft')
  ) {
    throw new Error('再開するキュー項目の取得またはフェーズを確認できません');
  }
  if (!entry.worktree) return null;
  const actual = await readDedicatedWorktree(db, taskId);
  if (!actual || actual.path !== entry.worktree.path || actual.branch !== entry.worktree.branch) {
    throw new Error('保留時の作業ツリーの実パスまたはブランチが一致しません');
  }
  return actual;
}

/** 作業場所の確認後、既存の実行開始イベントで保留記録を消費する。 */
export function observeResumeDispatch(
  db: Pick<Prisma.TransactionClient, 'workflowQueueItem'>,
  orchestrator: AgentOrchestrator,
  resume: ResumedPhase,
): void {
  resume.removeListener?.();
  const listener: Parameters<AgentOrchestrator['addEventListener']>[0] = (event) => {
    if (
      event.type !== 'execution_started' ||
      event.taskId !== resume.taskId ||
      resumedPhase.getStore() !== resume
    )
      return;
    resume.removeListener?.();
    resume.recorded = (async () => {
      const { claim, entry, taskId } = resume;
      const current = await db.workflowQueueItem.findUnique({ where: { id: claim.itemId } });
      if (!current || yieldOf(current)?.state !== 'resuming') return;
      const result = readQueueResult(current.result);
      delete result.ciRepairYield;
      result.ciRepairBoundaryPhase = entry.phase;
      const updated = await db.workflowQueueItem.updateMany({
        where: {
          id: claim.itemId,
          taskId,
          status: 'running',
          startedAt: claim.claimedAt,
          result: current.result,
        },
        data: { result: JSON.stringify(result) },
      });
      if (updated.count === 1) await reportRepairResumed(resume, event.executionId);
    })().catch((err) =>
      log.warn({ err, taskId: resume.taskId }, 'CI 修正後の再開記録を確定できませんでした'),
    );
  };
  orchestrator.addEventListener(listener);
  resume.removeListener = () => orchestrator.removeEventListener(listener);
}

/** A の実装担当が終了した時点で、後続の検証を通常の待ち行列に戻す。 */
export async function finishRepairImplementation(
  tx: Prisma.TransactionClient,
  claim: ItemClaim,
  taskId: number,
  phase: string,
): Promise<boolean> {
  const item = await tx.workflowQueueItem.findUnique({ where: { id: claim.itemId } });
  if (!item || item.taskId !== taskId || item.themeId == null) return false;
  const admission = admissionOf(item);
  if (admission?.state !== 'active') return false;
  const run = await tx.themeAutoRun.findFirst({ where: { themeId: item.themeId } });
  if (!run?.enabled || run.status !== 'running') return false;
  const result = readQueueResult(item.result);
  delete result.ciRepairAdmission;
  result.ciRepairContinuation = { phase, transitionId: admission.transitionId };
  const changed = await tx.workflowQueueItem.updateMany({
    where: {
      id: item.id,
      taskId,
      status: 'running',
      startedAt: claim.claimedAt,
      result: item.result,
    },
    data: {
      status: 'queued',
      priority: 50,
      currentPhase: phase,
      startedAt: null,
      result: JSON.stringify(result),
    },
  });
  if (changed.count !== 1) return false;
  const members = reservationMembers(run);
  if (
    members.some((member) => member.taskId === taskId) &&
    !(await writeThemeReservation(
      tx,
      run,
      members.filter((member) => member.taskId !== taskId),
    ))
  ) {
    throw new Error('CI 修正終了時にテーマ枠が変更されました');
  }
  return true;
}

export async function findResumeCandidate(tx: Prisma.TransactionClient, themeId: number) {
  const items = await tx.workflowQueueItem.findMany({
    where: { themeId, status: 'queued', result: { contains: '"ciRepairYield"' } },
    orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
  });
  for (const item of items) {
    const entry = yieldOf(item);
    if (!entry || !(await canResumeYield(tx, entry))) continue;
    const { dependenciesReady } = await import('../../queue-dequeue-candidate');
    const task = await tx.task.findUnique({ where: { id: item.taskId } });
    if (
      !task ||
      !['todo', 'in-progress'].includes(task.status) ||
      task.workflowDisabled ||
      task.haltReason ||
      (task.workflowStatus ?? 'draft') !== entry.phase ||
      !(await dependenciesReady(tx, item, task.parentId))
    )
      continue;
    return item;
  }
  return null;
}

export function replaceableReservation(capacity: Capacity, taskId: number) {
  const busy = new Set(capacity.running.map((item) => item.taskId));
  if (capacity.global.has(taskId) && capacity.local.has(taskId)) return undefined;
  return [...capacity.members].reverse().find((member) => !busy.has(member.taskId));
}
