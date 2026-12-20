/**
 * Workflow Reconciler / Question Auto-Answer
 *
 * Handles questions left unanswered in `awaiting_question` past the configured
 * wait (default 15 minutes, set on the settings screen; task 1654): adopts the
 * recommendation, holds the task when no recommendation can be chosen, or
 * notifies once when a human must decide. Also lifts holds once their question
 * is resolved by any path. Not responsible for raising questions, rendering
 * them, or the manual answer/resume paths.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import {
  TERMINAL_TASK_STATUSES,
  TERMINAL_WORKFLOW_STATUSES,
} from './workflow-reconciler-question-pause';
import { resolveHumanOverrideHold } from './question-auto-answer-override-gate';
import { questionWaitMs } from './question-timeout/question-fast-lane';
import { checkCriteriaRevision } from './question-timeout/criteria-revision-check';
import {
  classifyStaleQuestion,
  isPlanDecisionTimeoutQuestion,
  type QuestionNotifyReason,
} from './question-timeout/question-timeout-classify';
import { holdQuestionTask, releaseResolvedQuestionHolds } from './question-timeout/question-hold';
import {
  QUESTION_HOLD_CAUSES,
  QUESTION_TIMEOUT_STATUS,
  readLatestQuestionHold,
} from './question-timeout/question-hold-record';
import {
  readQuestionTimeoutSettings,
  resolveEffectiveTimeoutMs,
} from './question-timeout/question-timeout-settings-store';
import {
  adoptRecommendedAnswer,
  type AdoptAnswerDeps,
} from './question-timeout/question-auto-adopt';
import { notifyOnce, readPassRecords } from './question-timeout/question-timeout-pass-records';
import { criteriaListsOf } from '../task/task-criteria-revision';
import { parseQuestionOptionsBlock } from './question-options-parser';
import { isFileSplitQuestion } from './task-fit/file-split/file-split-timeout-keep';
import { applyQuestionAnswerByKind } from '../../routes/workflow/handlers/workflow-handlers-resume-dispatch';

const log = createLogger('workflow-reconciler');

/**
 * The answer path is the one the answer-question handler uses (kind-based
 * dispatch, task 902). The re-dispatch is imported lazily so services/ do not
 * load the routes layer's redispatch module at start-up.
 */
const ANSWER_DEPS: AdoptAnswerDeps = {
  applyAnswer: applyQuestionAnswerByKind,
  redispatchAfterAnswer: (taskId) =>
    import('../../routes/workflow/handlers/workflow-handlers-resume-redispatch').then((m) =>
      m.triggerReExecutionAfterAnswer(taskId),
    ),
};

/**
 * Give an in-flight manual answer time to land before acting. Mirrors
 * QUESTION_PAUSE_SETTLE_MS in workflow-reconciler-question-pause.ts.
 */
const SETTLE_WINDOW_MS = 2 * 60 * 1000;

/** One `awaiting_question` task snapshot considered by this pass. */
interface CandidateTask {
  id: number;
  title: string;
  status: string;
  workflowStatus: string | null;
  themeId?: number | null;
  updatedAt?: Date;
  acceptanceCriteria?: string | null;
}

/** Counts returned by {@link healStaleQuestionAutoAnswer}. */
export interface QuestionAutoAnswerResult {
  scanned: number;
  autoAnswered: number;
  skipped: number;
  held: number;
  released: number;
  notified: number;
}

type Outcome = 'adopted' | 'held' | 'notified' | 'skipped';

interface PassContext {
  nowMs: number;
  timeoutMs: number;
  enabledAt: number;
}

/**
 * One pass: lift resolved holds (always, even when switched off), then — when
 * switched on — handle every question that waited past the configured time.
 *
 * @param now - Current time (injectable for tests). / 現在時刻
 * @returns Counts of what the pass did. / 処理件数
 */
export async function healStaleQuestionAutoAnswer(
  now: Date = new Date(),
): Promise<QuestionAutoAnswerResult> {
  const nowMs = now.getTime();
  const result: QuestionAutoAnswerResult = {
    scanned: 0,
    autoAnswered: 0,
    skipped: 0,
    held: 0,
    released: 0,
    notified: 0,
  };
  result.released = await releaseResolvedQuestionHolds().catch((err) => {
    log.warn({ err }, '[reconciler] releaseResolvedQuestionHolds failed');
    return 0;
  });

  const settings = readQuestionTimeoutSettings(nowMs);
  if (!settings.enabled) return result;
  const ctx: PassContext = {
    nowMs,
    timeoutMs: resolveEffectiveTimeoutMs(settings),
    enabledAt: settings.enabledAt,
  };

  const tasks = await prisma.task
    .findMany({
      where: { workflowStatus: 'awaiting_question' },
      select: {
        id: true,
        title: true,
        status: true,
        workflowStatus: true,
        themeId: true,
        updatedAt: true,
        acceptanceCriteria: true,
      },
    })
    .catch(() => [] as CandidateTask[]);

  for (const task of tasks) {
    result.scanned++;
    try {
      const outcome = await handleOne(task, ctx);
      if (outcome === 'adopted') result.autoAnswered++;
      else if (outcome === 'held') result.held++;
      else if (outcome === 'notified') result.notified++;
      else result.skipped++;
    } catch (err) {
      result.skipped++;
      log.warn(
        { err, taskId: task.id },
        '[reconciler] healStaleQuestionAutoAnswer: task failed — skipping and continuing',
      );
    }
  }
  return result;
}

async function handleOne(task: CandidateTask, ctx: PassContext): Promise<Outcome> {
  if (TERMINAL_TASK_STATUSES.has(task.status)) return 'skipped';
  if (task.workflowStatus && TERMINAL_WORKFLOW_STATUSES.has(task.workflowStatus)) return 'skipped';

  const pause = await prisma.workflowTransition.findFirst({
    where: { taskId: task.id, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, createdAt: true, fromStatus: true, metadata: true },
  });
  if (!pause) return 'skipped';

  const questionFile = await prisma.workflowFile.findFirst({
    where: { taskId: task.id, fileType: 'question' },
    select: { id: true, sha256: true, content: true, updatedAt: true },
  });
  if (!questionFile) return 'skipped';

  // The wait never starts before the pause, the last question edit, or the
  // moment the feature was switched on (no burst at roll-out, d6).
  const startMs = Math.max(
    pause.createdAt.getTime(),
    questionFile.updatedAt.getTime(),
    ctx.enabledAt,
  );
  // NOTE: A criteria-only question takes the short wait (question-fast-lane.ts).
  const waitMs = questionWaitMs(questionFile.content, ctx.timeoutMs);
  if (ctx.nowMs - startMs < waitMs) return 'skipped';

  const latest = await prisma.workflowTransition.findFirst({
    where: { taskId: task.id, NOT: { toStatus: QUESTION_TIMEOUT_STATUS } },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (latest && ctx.nowMs - latest.createdAt.getTime() < SETTLE_WINDOW_MS) return 'skipped';

  const hold = await readLatestQuestionHold(prisma, task.id);
  if (hold?.cause === QUESTION_HOLD_CAUSES.held && hold.metadata?.pauseTransitionId === pause.id) {
    return 'skipped';
  }
  // F2: only an adoption ends this pause's handling; a notice only stops a second notice.
  const records = await readPassRecords(task.id, pause.id);
  if (records.adoptedForPause) return 'skipped';

  let themeAutoRunStopped = false;
  if (task.themeId != null) {
    const autoRun = await prisma.themeAutoRun
      // findFirst: themeId is unique per workspace now, so it is not a filter findUnique can take.
      .findFirst({ where: { themeId: task.themeId }, select: { enabled: true } })
      .catch(() => null);
    themeAutoRunStopped = !!autoRun && !autoRun.enabled;
  }
  const overrideHold = (await resolveHumanOverrideHold(task.id)).hold;

  const decision = await checkCriteriaRevision(
    prisma,
    task.id,
    pause,
    classifyStaleQuestion({
      pause,
      content: questionFile.content,
      themeAutoRunStopped,
      adoptedCount: records.adoptedCount,
      overrideHold,
      acceptanceCriteria: criteriaListsOf({
        goals: null,
        constraints: null,
        acceptanceCriteria: task.acceptanceCriteria ?? null,
      }).acceptanceCriteria,
    }),
  );
  const minutes = Math.round(waitMs / 60_000);
  const elapsedMinutes = Math.round((ctx.nowMs - startMs) / 60_000);

  const notify = async (reason: QuestionNotifyReason): Promise<Outcome> => {
    if (records.notifiedForPause) return 'skipped';
    const block = parseQuestionOptionsBlock(questionFile.content);
    const dedicated =
      isPlanDecisionTimeoutQuestion(block, pause) || isFileSplitQuestion(block, pause);
    if (dedicated && !task.updatedAt) return 'skipped';
    const version =
      dedicated && task.updatedAt
        ? { ...questionFile, pauseTransitionId: pause.id, taskUpdatedAt: task.updatedAt }
        : undefined;
    return (await notifyOnce(task, pause.id, reason, minutes, version)) ? 'notified' : 'skipped';
  };
  if (decision.action === 'notify') return notify(decision.reason);
  if (decision.action === 'hold') {
    const held = await holdQuestionTask({
      taskId: task.id,
      title: task.title,
      themeId: task.themeId ?? null,
      observedUpdatedAt: task.updatedAt ?? new Date(0),
      pauseTransitionId: pause.id,
      reason: decision.reason,
      minutes,
    });
    if (held === 'held') return 'held';
    if (held === 'already_excluded') return notify('already_excluded');
    return 'skipped';
  }
  try {
    const adopted = await adoptRecommendedAnswer(
      {
        task,
        pause,
        questionFile,
        block: decision.block,
        dedicated: Boolean(decision.dedicated),
        timeoutMs: waitMs,
        elapsedMinutes,
      },
      ANSWER_DEPS,
    );
    if (adopted === 'outdated') return 'skipped';
  } catch (err) {
    // A human answered first or the question changed (F3): nothing recorded, nothing sent.
    const code = (err as { code?: unknown })?.code;
    if (
      code === 'question_outdated' ||
      code === 'question_already_answered' ||
      code === 'question_auto_adopt_cap' ||
      code === 'auto_answer_stale' ||
      code === 'criteria_change_unapplicable' ||
      code === 'auto_answer_needs_human'
    )
      return 'skipped';
    if (decision.dedicated) {
      log.warn({ err, taskId: task.id }, '[reconciler] ファイル件数の質問に回答できませんでした');
      return notify(
        decision.dedicated.kind === 'file_split'
          ? 'file_split_apply_failed'
          : 'plan_decision_apply_failed',
      );
    }
    throw err;
  }
  return 'adopted';
}
