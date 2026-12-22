/**
 * self-check-apply
 *
 * The I/O side of the implementer's handoff (task 1583): evaluating it
 * against the latest self-verification job and holding the task before the
 * verifier (back to the implementer entry, or to a question after two holds).
 * The decision itself is pure (self-check-handoff.ts); records live in
 * self-check-record.ts; collaborators are injectable for tests.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { loadSelfCheckRecord } from './self-check-record';
import { recordTransition, type RecordTransitionInput } from '../transition-recorder';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
import {
  MAX_CONSECUTIVE_HOLDS,
  SELF_CHECK_CAUSES,
  countConsecutiveHolds,
  countPriorQuestions,
  decideHandoff,
  type HandoffDecision,
  type HandoffJob,
  type SelfCheckRecord,
} from './self-check-handoff';
import { buildHoldQuestion } from './self-check-question';
import { failClosedHandoff, type FailClosedStage } from './self-check-block';
import { taskExecutionFilter } from '../auto-run/task-execution-sessions';
import { resolveReportVerdict } from '../report-deliverable/report-declaration';
import type { EntryPreview } from '../entry-point-check/entry-point-preview';

/** Fail-closed stop applied when the handoff cannot be decided (self-check-block.ts). */
type FailClosed = (taskId: number, stage: FailClosedStage, err: unknown) => Promise<void>;

export { loadSelfCheckRecord, saveSelfCheckRecord } from './self-check-record';

const log = createLogger('workflow:self-check');

/** Collaborators of the handoff; the defaults hit the DB, tests swap them. */
export interface SelfCheckDeps {
  readTask(taskId: number): Promise<{
    title: string;
    workflowStatus: string | null;
    acceptanceCriteria: string | null;
    description: string | null;
  } | null>;
  findWorktree(taskId: number): Promise<string | null>;
  /** True for a declared report task with a confirmed empty diff (task 1866). */
  reportExempt?(taskId: number, worktreePath: string): Promise<boolean>;
  latestJob(taskId: number): Promise<HandoffJob | null>;
  /** Entry rows no test mentions, shown by POST /self-check only (task 2130). */
  previewEntryPoints?(taskId: number, worktreePath: string): Promise<EntryPreview>;
  loadRecord(taskId: number): Promise<SelfCheckRecord | null>;
  currentFingerprint(taskId: number, worktreePath: string): Promise<string | null>;
  causesNewestFirst(taskId: number): Promise<string[]>;
  entryStatus(taskId: number): Promise<string>;
  /** Compare-and-set of workflowStatus; false when another writer moved it. */
  casStatus(taskId: number, from: string, to: string, at: Date): Promise<boolean>;
  writeQuestion(taskId: number, content: string): Promise<void>;
  recordTransition(input: RecordTransitionInput): Promise<void>;
  latestExecutionId(taskId: number): Promise<number | null>;
  resumeRunner(
    taskId: number,
    receipt: { updatedAt: Date; workflowStatus: string; executionId: number | null },
  ): Promise<void>;
}

/** Production collaborators. */
export function defaultSelfCheckDeps(): SelfCheckDeps {
  return {
    readTask: (taskId) =>
      prisma.task.findUnique({
        where: { id: taskId },
        select: { title: true, workflowStatus: true, acceptanceCriteria: true, description: true },
      }) as ReturnType<SelfCheckDeps['readTask']>,
    findWorktree: async (taskId) =>
      (
        await prisma.agentSession.findFirst({
          where: { config: { taskId }, worktreePath: { not: null } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          select: { worktreePath: true },
        })
      )?.worktreePath ?? null,
    reportExempt: async (taskId, worktreePath) =>
      (await resolveReportVerdict(taskId, worktreePath)).kind === 'exempt',
    latestJob: async (taskId) => (await import('../verification-job-store')).getLatestJob(taskId),
    previewEntryPoints: async (taskId, worktreePath) =>
      (await import('../entry-point-check/entry-point-preview')).previewEntryRows(
        taskId,
        worktreePath,
      ),
    loadRecord: loadSelfCheckRecord,
    currentFingerprint: async (taskId, worktreePath) => {
      const { buildCacheInputs, computeVerificationCacheKey } =
        await import('../verification-cache-key');
      return computeVerificationCacheKey(await buildCacheInputs(taskId, worktreePath)).catch(
        () => null,
      );
    },
    causesNewestFirst: async (taskId) =>
      (
        await prisma.workflowTransition.findMany({
          where: { taskId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 30,
          select: { cause: true },
        })
      ).map((r) => r.cause),
    entryStatus: async (taskId) =>
      (await import('../verify-tamper-verdict')).resolveImplementEntryStatus(taskId),
    casStatus: async (taskId, from, to, at) =>
      (
        await prisma.task.updateMany({
          where: { id: taskId, workflowStatus: from },
          data: { workflowStatus: to, updatedAt: at },
        })
      ).count === 1,
    writeQuestion: async (taskId, content) => {
      const { writeWorkflowFile } = await import('../workflow-file-utils');
      await writeWorkflowFile(taskId, 'question', content);
    },
    recordTransition,
    latestExecutionId: async (taskId) => {
      // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
      const ofTask = await taskExecutionFilter(prisma, taskId);
      if (!ofTask) return null;
      const latest = await prisma.agentExecution.findFirst({
        where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
      });
      return latest?.id ?? null;
    },
    resumeRunner: async (taskId, receipt) =>
      (await import('../verify-self-repair-resume')).ensureRunnerResumes(taskId, receipt),
  };
}

/**
 * Evaluate the handoff for a task from its stored state.
 *
 * @param taskId - Task / タスクID
 * @param worktreePath - Task worktree / worktree
 * @param deps - Collaborators / 協調オブジェクト
 * @returns The decision and the runId it judged / 判定と対象の runId
 */
export async function evaluateHandoff(
  taskId: number,
  worktreePath: string,
  deps: SelfCheckDeps,
  task?: { acceptanceCriteria: string | null; description: string | null } | null,
): Promise<{ decision: HandoffDecision; runId: string | null }> {
  const row = task ?? (await deps.readTask(taskId));
  const { resolveAcceptanceCriteria } =
    await import('../../agents/verification/acceptance-self-check');
  const [job, record, currentFingerprint] = await Promise.all([
    deps.latestJob(taskId),
    deps.loadRecord(taskId),
    deps.currentFingerprint(taskId, worktreePath).catch(() => null),
  ]);
  const decision = decideHandoff({
    job,
    record,
    currentFingerprint,
    acceptanceCriteria: resolveAcceptanceCriteria(row ?? {}),
  });
  return { decision, runId: job?.runId ?? null };
}

/**
 * Hold the task before the verifier when its self-check is not ready.
 * Called from the implementer's post-processing; `stop` means the verifier
 * must not start. Never throws: an error while evaluating or applying the
 * hold fails closed (queue item released, task blocked) and returns `stop`.
 *
 * @param taskId - Task whose implementer just succeeded / 実装担当が終わったタスク
 * @param deps - Collaborators (default: the DB) / 協調オブジェクト
 * @param failClosed - Stop used when the hold cannot be decided / 判定できない時の停止
 * @returns `proceed` to start the verifier, `stop` to stay out of it / 進めるか止めるか
 */
export async function applySelfCheckHandoff(
  taskId: number,
  deps: SelfCheckDeps = defaultSelfCheckDeps(),
  failClosed: FailClosed = failClosedHandoff,
): Promise<'proceed' | 'stop'> {
  // NOTE: Task 1583 F1 — an error before the hold used to return `proceed`, which
  // started the verifier over a known machine-check failure. It now fails closed.
  const stopClosed = async (stage: FailClosedStage, err: unknown): Promise<'stop'> => {
    log.warn({ err, taskId, stage }, '[self-check] handoff failed — failing closed');
    await failClosed(taskId, stage, err).catch(() => {});
    return 'stop';
  };
  if ((process.env.RAPITAS_SELF_CHECK_HANDOFF ?? 'on').toLowerCase() === 'off') return 'proceed';
  let decision: HandoffDecision;
  let runId: string | null;
  let title: string; // assigned in try before any read; catch returns
  try {
    const task = await deps.readTask(taskId);
    // The implementer itself asked a question: stay paused, never start the verifier.
    if (task?.workflowStatus === 'awaiting_question') return 'stop';
    if (!task || task.workflowStatus !== 'in_progress') return 'proceed';
    title = task.title;
    const worktreePath = await deps.findWorktree(taskId);
    if (!worktreePath) return 'proceed';
    // A failed read counts as "not exempt": the usual self-check then decides.
    if (await deps.reportExempt?.(taskId, worktreePath).catch(() => false)) {
      log.info({ taskId }, '[self-check] report deliverable with no change — nothing to hold');
      return 'proceed';
    }
    ({ decision, runId } = await evaluateHandoff(taskId, worktreePath, deps, task));
  } catch (err) {
    return stopClosed('evaluate', err);
  }
  if (decision.ready) return 'proceed';

  const causes = await deps.causesNewestFirst(taskId).catch(() => [] as string[]);
  const holds = countConsecutiveHolds(causes);
  const at = new Date();
  let entry: string;
  try {
    entry = await deps.entryStatus(taskId);
    if (!(await deps.casStatus(taskId, 'in_progress', entry, at))) {
      log.info({ taskId }, '[self-check] status moved under us — not starting the verifier');
      return 'stop';
    }
  } catch (err) {
    return stopClosed('hold', err);
  }
  try {
    return await holdOrAsk(taskId, deps, { decision, runId, title, causes, holds, entry, at });
  } catch (err) {
    // The status already left in_progress, so the runner re-runs the implementer.
    log.warn({ err, taskId }, '[self-check] hold write failed after the status moved');
    return 'stop';
  }
}

async function holdOrAsk(
  taskId: number,
  deps: SelfCheckDeps,
  c: {
    decision: HandoffDecision;
    runId: string | null;
    title: string;
    causes: string[];
    holds: number;
    entry: string;
    at: Date;
  },
): Promise<'stop'> {
  const { decision, runId, title, causes, holds, entry, at } = c;
  const metadata = { blockers: decision.blockers, notes: decision.notes, runId, holds: holds + 1 };
  if (holds < MAX_CONSECUTIVE_HOLDS) {
    await deps.recordTransition({
      taskId,
      fromStatus: 'in_progress',
      toStatus: entry,
      actor: 'system',
      cause: SELF_CHECK_CAUSES.hold,
      metadata,
    });
    await deps
      .resumeRunner(taskId, {
        updatedAt: at,
        workflowStatus: entry,
        executionId: await deps.latestExecutionId(taskId).catch(() => null),
      })
      .catch((err) => log.warn({ err, taskId }, '[self-check] runner resume failed'));
    log.info({ taskId, holds: holds + 1 }, '[self-check] held before the verifier');
    return 'stop';
  }
  // NOTE: Order matters — the status is already off in_progress, so a crash
  // after the write leaves question.md with the implementer re-running, never
  // a question beside an in_progress task that would start the verifier.
  const priorQuestions = countPriorQuestions(causes);
  await deps.writeQuestion(
    taskId,
    buildHoldQuestion({ taskTitle: title, decision, priorQuestions }),
  );
  if (!(await deps.casStatus(taskId, entry, 'awaiting_question', new Date()))) return 'stop';
  await deps.recordTransition({
    taskId,
    fromStatus: entry,
    toStatus: 'awaiting_question',
    actor: 'system',
    cause: SELF_CHECK_CAUSES.question,
    metadata: {
      ...metadata,
      previousStatus: entry,
      kind: 'execution_continuation',
      priorQuestions,
    },
  });
  log.info({ taskId }, '[self-check] holds did not clear — asked a question');
  return 'stop';
}
