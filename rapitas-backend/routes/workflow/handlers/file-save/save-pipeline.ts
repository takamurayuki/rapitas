/**
 * FileSave Save Pipeline
 *
 * The save of a workflow file once the guards passed: content prep → status
 * transition → critic gate → plan post-processing → verify post-save automation,
 * then the response. Not responsible for the guards or the review reservation
 * (workflow-handlers-files.ts). Not re-exported by ./index to avoid a cycle.
 */

import { prisma } from '../../../../config';
import { withTaskLifecycleLock } from '../../../../services/workflow/task-lifecycle-lock';
import { reserveCritique } from '../../../../services/workflow/phase-critic/critic-inflight';
import { recordVerifyRoundInBackground } from '../../../../services/workflow/verify-round';
import {
  guardParentSubtasksTerminal,
  prepareAndPersistContent,
  computeAndApplyStatusTransition,
  runPhaseCriticGate,
  runPlanPostProcessing,
  runVerifyPostSaveAutomation,
} from './index';
import { buildSaveResponse } from './support/save-response';
import type { ResolvedWorkflowTask, GuardStatusTransitionOutcome } from './guards';
import type { WorkflowFileType } from '../../core/workflow-helpers';

/** The save pipeline after the guards passed (split out so the reservation is released in one place). */
export async function saveGuardedFile(
  taskId: number,
  fileType: WorkflowFileType,
  body: unknown,
  set: { status: number },
  resolved: ResolvedWorkflowTask,
  guard: Extract<GuardStatusTransitionOutcome, { ok: true }>,
  /** In-process callers only (API executor): throws once the run was stopped. */
  assertOwnership?: () => void,
) {
  const { status: currentStatusForGuard, lateFail } = guard;
  await guardParentSubtasksTerminal(taskId, fileType, currentStatusForGuard);

  const prep = await prepareAndPersistContent({
    taskId,
    fileType,
    body,
    currentStatusForGuard,
    // Task 1663: the merge hold is recorded before the failing report is written.
    beforePersist: lateFail
      ? async () => {
          const { recordLateFailVerify } = await import('./late-fail/admission');
          await recordLateFailVerify(taskId, lateFail);
        }
      : undefined,
  });
  if (!prep.ok) {
    set.status = prep.status;
    return prep.body;
  }
  const { content, fileLanguage, savedContent } = prep;
  // Task 1583: one verifier round per verify.md save (late findings); never blocks the save.
  if (fileType === 'verify') recordVerifyRoundInBackground(taskId, savedContent);

  const currentStatus = resolved.task.workflowStatus;

  // Question saves (awaiting_question writes) are serialized on the same
  // taskId lock the scheduler's advanceActiveTask uses for its
  // resolveTaskWorkflowState read, so a scheduler tick can never observe a
  // stale workflowStatus mid-write and fall into the queue-loss re-enqueue
  // branch (task #901). research/plan/verify never write awaiting_question
  // and are excluded — verify in particular can run
  // runVerifyPostSaveAutomation for minutes, which must not block the
  // scheduler's same-task lock.
  // NOTE: plan_created is written before the critique registers; reserve so an
  // auto-approval cannot slip into that window (task 1593).
  const releaseCritique = fileType === 'plan' ? reserveCritique(taskId) : undefined;
  let transition: Awaited<ReturnType<typeof computeAndApplyStatusTransition>>;
  let critic: Awaited<ReturnType<typeof runPhaseCriticGate>>;
  try {
    transition =
      fileType === 'question'
        ? await withTaskLifecycleLock(taskId, () =>
            computeAndApplyStatusTransition({ taskId, fileType, currentStatus, savedContent }),
          )
        : await computeAndApplyStatusTransition({
            taskId,
            fileType,
            currentStatus,
            savedContent,
            lateFail: !!lateFail,
            assertOwnership,
          });
    critic = await runPhaseCriticGate({
      taskId,
      fileType,
      newStatus: transition.newStatus,
      savedContent,
      workflowMode: resolved.task.workflowMode,
    });
  } finally {
    releaseCritique?.();
  }
  let newStatus = critic.newStatus;
  let criticRejection = critic.criticRejection;

  // The plan is made against the criteria, so they are settled first: the
  // researcher's criteria review can stop a person's task here (#1561).
  if (fileType === 'research' && newStatus === 'research_done') {
    const { settleCriteriaFromResearch } =
      await import('../../../../services/workflow/research-criteria-review');
    const stopped = await settleCriteriaFromResearch(taskId, savedContent, (rejection) => {
      // The critique held back for the rewrite rejected the report (task 2308).
      criticRejection = rejection;
      newStatus = rejection.rolledBackTo;
    });
    if (stopped) newStatus = 'awaiting_question';
  }

  const planPost = await runPlanPostProcessing({
    taskId,
    fileType,
    newStatus,
    content,
    fileLanguage,
  });
  newStatus = planPost.newStatus;
  const { autoApproved, splitResult } = planPost;

  // A stop must not start the review or commit/PR.
  if (fileType === 'verify') assertOwnership?.();

  // Completion gate → adversarial jury → commit/PR/merge, registered as ONE
  // in-flight unit before any of it runs (task 660: registering only the
  // commit/PR stage left the gate + jury unregistered and the runner blocked
  // task 658 mid-jury, 3.5 minutes before its PR landed).
  const commitPr = await runVerifyPostSaveAutomation({
    completionReceipt: transition.completionReceipt,
    taskId,
    fileType,
    newStatus,
    savedContent,
  });
  newStatus = commitPr.newStatus;
  const { taskMarkedDone, autoCommitPRResult } = commitPr;

  // Telemetry: a verify save that left the task BLOCKED by any gate (NOT a
  // self-repair bounce — those leave it in-progress for a re-run) is recorded
  // as a blocked outcome, so the per-theme difficulty signal reflects failures
  // as well as successes.
  if (fileType === 'verify' && !taskMarkedDone) {
    const cur = await prisma.task
      .findUnique({ where: { id: taskId }, select: { status: true } })
      .catch(() => null);
    if (cur?.status === 'blocked') {
      import('../../../../services/workflow/outcome-telemetry')
        .then(({ recordTaskOutcome }) => recordTaskOutcome(taskId, 'blocked'))
        .catch(() => {});
    }
  }

  return buildSaveResponse({
    taskId,
    fileType,
    currentStatus,
    newStatus,
    autoApproved,
    splitResult,
    criticRejection,
    taskMarkedDone,
    autoCommitPRResult,
    lateFailAdmitted: !!lateFail,
    reviewOutcome: commitPr.reviewOutcome,
  });
}
