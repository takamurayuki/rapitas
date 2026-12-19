/**
 * recheck-gate
 *
 * The implementer re-check of task 1572: a companion selected without a plan
 * (it carries a `parallel_recheck_pending` mark) is compared again, with its
 * planned files, against every task running in its theme and on its
 * repository right before its implementer starts. It proceeds when nothing
 * collides and is held (the runner re-queues it) when something does; the
 * reason goes to WorkflowTransition metadata and the cycle log once per change.
 * Since task 1574 it first requires the theme slot and a running queue item of
 * any task whose theme has auto-run enabled (see ../slot). A manual execution
 * (task 1594) turns that requirement off and adds the tasks running right now.
 * Not responsible for selection or for the open-PR overlap hold.
 */
import { createLogger } from '../../../../../config/logger';
import type { WorkflowAdvanceResult } from '../../../workflow-agent-executor';
import type { RoleTransition, WorkflowStatus } from '../../../workflow-types';
import type { ParallelVerdict, ThemeActiveSet } from '../parallel-types';
import type { PeerActiveTask } from '../repository-peers';
import { noteContradiction, readNoRepoChange } from '../no-repo-change';
import { clearRecheckHold, readRecheckMark } from './recheck-state';
import { writeRecheckPassed } from './recheck-passed';
import {
  collectRecheckOpponents,
  createModeAwareReader,
  dropNewerMarked,
  type RecheckOpponent,
} from './recheck-opponents';
import { holdImplementer as hold, noOpponent, type HoldInput } from './recheck-hold';
import { findCollision } from './recheck-judge';
import { markPlanningOpponents } from './recheck-companion-mark';
import { resolveThemeSlot } from '../slot/theme-slot-policy';
import { guardSlotRequirements } from '../slot/slot-gate';
import { guardEnrolledParallel } from '../slot/enrolled-parallel';

const log = createLogger('workflow:parallel-recheck');

/** Collaborators, injectable for tests. Defaults resolve lazily (no static DB import). */
export interface RecheckGateDeps {
  getPrisma: () => Promise<unknown>;
  readActiveSet: (prisma: unknown, themeId: number) => Promise<ThemeActiveSet>;
  loadPeers: (prisma: unknown, themeId: number) => Promise<PeerActiveTask[]>;
  readMode: (prisma: unknown, taskId: number) => Promise<string | null>;
  readArtifact: (taskId: number, fileType: 'plan' | 'research') => Promise<string | null>;
  /** Judge the candidate against one opponent with the existing pair rules. */
  judge: (
    prisma: unknown,
    opponent: RecheckOpponent,
    candidateId: number,
    cwd: string | null,
    readPlan: (taskId: number) => Promise<string | null>,
  ) => Promise<ParallelVerdict>;
  now: () => number;
  /** Queue a held task with its themeId. */
  enqueue: (item: { taskId: number; themeId: number; priority: number }) => Promise<unknown>;
  /** Release an approved task's waiting_approval item back to queued. */
  syncApproval: (taskId: number, prisma: unknown) => Promise<unknown>;
}

type Client = Parameters<typeof import('../parallel-filter').buildParallelFilter>[0];

const defaultDeps: RecheckGateDeps = {
  getPrisma: async () => (await import('../../../../../config')).prisma,
  readActiveSet: async (prisma, themeId) =>
    (await import('../theme-active-set')).readThemeActiveSet(prisma as Client, themeId),
  // Strict: an unreadable peer list must reach the gate as a failure, not as "no peers".
  loadPeers: async (prisma, themeId) =>
    (await import('../repository-peers')).loadRepositoryPeerActiveTasks(prisma as Client, themeId, {
      strict: true,
    }),
  readMode: async (prisma, taskId) => {
    const row = await (prisma as Client).task.findUnique({
      where: { id: taskId },
      select: { workflowMode: true },
    });
    return row?.workflowMode ?? null;
  },
  readArtifact: async (taskId, fileType) =>
    (await import('../../../workflow-file-utils')).readWorkflowFile(taskId, fileType),
  judge: async (prisma, opponent, candidateId, cwd, readPlan) => {
    const { buildParallelFilter } = await import('../parallel-filter');
    // requirePlans on every side: this is the last check before files change, so
    // an opponent without a plan is waited on (ordering prevents cycles) unless
    // it is still researching, in which case it is marked to check later (2052).
    let planningIds: number[] = [];
    const filter = buildParallelFilter(
      prisma as Client,
      [{ taskId: opponent.taskId, sameTheme: true }],
      cwd,
      {
        readPlan,
        onAdmit: (_id, admission) => {
          planningIds = admission.planningOpponentIds ?? [];
        },
      },
    );
    const verdict = await filter({ id: candidateId, status: 'todo' });
    if (verdict.ok && !(await markPlanningOpponents(prisma, null, planningIds, {}))) {
      // Surfaces as judge_failed, which the hang backstop does not exempt.
      throw new Error(`could not mark researching task ${opponent.taskId}`);
    }
    return verdict;
  },
  now: () => Date.now(),
  enqueue: async (item) =>
    (await import('../../../workflow-queue')).WorkflowQueueService.getInstance().enqueue(item),
  syncApproval: async (taskId, prisma) =>
    (await import('../../../plan-approval-queue-sync')).syncQueueAfterPlanApproval(
      taskId,
      prisma as Client,
    ),
};

/** The slice of the resolved task the gate needs. */
export interface RecheckGateTask {
  themeId: number | null;
  theme: { workingDirectory: string | null } | null;
}

/** How a caller outside the auto-run runner changes the gate. Defaults keep the runner's. */
export interface RecheckGateOptions {
  /** Hold a task that has no slot in its theme (default true). / 在籍を要求するか */
  requireEnrollment?: boolean;
  /** Tasks running on the same repository now; always compared. / 実行中のタスク */
  loadRunningTaskIds?: () => Promise<number[]>;
  /** Do not write the passed row; return `consume` instead. / しるしの消化を呼び出し元に任せる */
  deferConsume?: boolean;
}

export type RecheckGateOutcome =
  | { done: true; result: WorkflowAdvanceResult; hold?: HoldInput }
  | { done: false; consume?: () => Promise<void> };

/**
 * Gate the implementer: theme slot and running item, then the parallel judgement.
 *
 * @param taskId - Task about to run its implementer / 実装に入るタスク
 * @param transition - Resolved role transition / 遷移
 * @param task - Theme and working directory / テーマと作業ディレクトリ
 * @param currentStatus - Status reported while held / 保留時のステータス
 * @param workflowMode - The task's workflow mode / ワークフローモード
 * @param deps - Test overrides / テスト用差し替え
 * @param options - Manual-execution behaviour / 手での実行向けの指定
 * @returns Early-return result while held, else continue / 保留中は早期終了
 */
export async function guardParallelRecheck(
  taskId: number,
  transition: RoleTransition,
  task: RecheckGateTask,
  currentStatus: WorkflowStatus,
  workflowMode: string | null,
  deps: Partial<RecheckGateDeps> = {},
  options: RecheckGateOptions = {},
): Promise<RecheckGateOutcome> {
  const requireEnrollment = options.requireEnrollment ?? true;
  if (transition.role !== 'implementer') return { done: false };
  const d: RecheckGateDeps = { ...defaultDeps, ...deps };
  const prisma = await d.getPrisma();
  const ctx = { taskId, themeId: task.themeId, transition, currentStatus, prisma, now: d.now };

  let mark: Awaited<ReturnType<typeof readRecheckMark>>;
  try {
    mark = await readRecheckMark(prisma, taskId);
  } catch (err) {
    log.warn({ err, taskId }, '[parallel-recheck] mark read failed — holding');
    return hold(ctx, null, noOpponent('mark_read_failed', 'could not read the re-check mark'));
  }
  // NOTE: Without the enrolment requirement the slot checks are skipped whole;
  // guardSlotRequirements would also queue a manually executed task.
  const slot = requireEnrollment
    ? await resolveThemeSlot(prisma, taskId)
    : ({ kind: 'not_required' } as const);
  const input = { ctx, d, cwd: task.theme?.workingDirectory ?? null, workflowMode };
  if (slot.kind !== 'not_required') {
    const missing = await guardSlotRequirements(input, slot, mark.pending ? mark.markAt : null);
    if (missing) return missing;
  }
  if (!mark.pending || mark.markAt == null) {
    if (slot.kind === 'enrolled') {
      return (await guardEnrolledParallel(input, slot)) ?? { done: false };
    }
    clearRecheckHold(taskId);
    return { done: false };
  }
  const markAt = mark.markAt;
  // テーマ削除後も未消化の印は残るため、在籍なしとして実装を保留する。
  // NOTE: a planning_active mark adds no slot requirement — its task may run from
  // the queue or another theme; guardSlotRequirements above still applies.
  const needsSlot = requireEnrollment && !mark.planningActive;
  if (needsSlot && task.themeId == null) {
    return hold(ctx, markAt, noOpponent('not_enrolled', 'task holds no slot in its theme'));
  }
  const themeId = task.themeId;
  let set: ThemeActiveSet = { headTaskId: null, companions: [], raw: null, readable: true };
  if (themeId != null) {
    set = await d
      .readActiveSet(prisma, themeId)
      .catch(() => ({ headTaskId: null, companions: [], raw: null, readable: false }));
  }
  if (!set.readable) {
    return hold(ctx, markAt, noOpponent('active_set_unreadable', 'theme running set unreadable'));
  }
  const members = [set.headTaskId, ...set.companions.map((c) => c.taskId)];
  if (needsSlot && !members.includes(taskId)) {
    // NOTE: G1 — the slot was lost (auto-run stopped, selection undone,
    // addCompanion failed) while the mark is unconsumed. A self-driven advance
    // (plan auto-approve, resume-redispatch, post-restart) must not start the
    // implementer unchecked, so hold until auto-run selects the task again.
    return hold(ctx, markAt, noOpponent('not_enrolled', 'task holds no slot in its theme'));
  }

  let peers: PeerActiveTask[] = [];
  try {
    if (themeId != null) peers = await d.loadPeers(prisma, themeId);
  } catch (err) {
    log.warn({ err, taskId }, '[parallel-recheck] peer read failed');
    // NOTE: a planning_active mark is consumed when nothing is running, so an
    // unreadable peer list must not pass for an empty one (task 2052).
    if (mark.planningActive) {
      return hold(ctx, markAt, noOpponent('peers_unreadable', 'repository peers unreadable'));
    }
  }
  let opponents: RecheckOpponent[] = dropNewerMarked(
    { taskId, markAt },
    await collectRecheckOpponents(taskId, set, peers, (id) => readRecheckMark(prisma, id)),
  );
  if (options.loadRunningTaskIds) {
    let running: Set<number>;
    try {
      running = new Set((await options.loadRunningTaskIds()).filter((id) => id !== taskId));
    } catch (err) {
      log.warn({ err, taskId }, '[parallel-recheck] running task read failed — holding');
      return hold(ctx, markAt, noOpponent('running_tasks_unreadable', 'running tasks unreadable'));
    }
    // A task that is really running is compared even if it queued later.
    opponents = [
      ...opponents.filter((o) => !running.has(o.taskId)),
      ...[...running].map((id) => ({ taskId: id, sameTheme: true, markAt: null })),
    ];
  }
  const readPlan = createModeAwareReader(
    { readMode: (id) => d.readMode(prisma, id), readArtifact: d.readArtifact },
    { [taskId]: workflowMode },
  );
  const rules = await import('../parallel-safety-rules');
  const candPlan = await readPlan(taskId);
  const { exempt, conflict } = readNoRepoChange(candPlan);
  // A declared no-change plan is still judged below: stated dependencies hold it.
  if (!exempt && rules.isEmptyPlanFileSet(rules.collectPlanFiles(candPlan))) {
    // Nothing running means nothing to overlap; the mark stays for the next advance.
    // NOTE: not a planning_active one — left pending, later tasks would keep
    // skipping this one as "checks later" while it implements.
    if (!requireEnrollment && opponents.length === 0 && !mark.planningActive) {
      clearRecheckHold(taskId);
      return { done: false };
    }
    // A planning_active mark with nothing running is consumed below, else it would
    // hold forever and others would keep skipping this task as "checks later".
    if (!mark.planningActive || opponents.length > 0) {
      const missing = noOpponent('candidate_files_missing', 'no planned files to compare');
      missing.comparedTaskIds = opponents.map((o) => o.taskId);
      return hold(ctx, markAt, noteContradiction(missing, conflict));
    }
  }

  const collision = await findCollision(
    { judge: d.judge, prisma, taskId, cwd: input.cwd, readPlan },
    opponents,
  );
  if (collision) return hold(ctx, markAt, noteContradiction(collision, conflict));

  clearRecheckHold(taskId);
  const compared = opponents.map((o) => o.taskId);
  const consume = () => writeRecheckPassed(prisma, taskId, currentStatus, compared);
  log.info({ taskId, compared }, '[parallel-recheck] no overlap — implementer proceeds');
  if (options.deferConsume) return { done: false, consume };
  await consume();
  return { done: false };
}
