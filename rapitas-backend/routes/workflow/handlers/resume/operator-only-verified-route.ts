/**
 * Resume / Operator-Only Verified Route
 *
 * Decides whether an answer that only asked an operator to act may return the
 * task to `verify_done` and hand it to the merge watcher (task 1664). Every
 * condition must be proven from records, git and gh; anything unproven keeps the
 * old route. Not responsible for writing the resumed status or for merging.
 */
import { createLogger, prisma } from '../../../../config';
import { INVALIDATING_CAUSES } from '../../../../services/workflow/ci-repair-round/head-unchanged';
import { hasUnresolvedLateFailVerify } from '../../../../services/workflow/late-fail-verify/state';
import { PLAN_DECISION_QUESTION_CAUSE } from '../../../../services/workflow/plan-decision/plan-decision-causes';
import { matchQuestionSelections } from '../../../../services/workflow/question-answer-routing';
import { parseQuestionOptionsBlock } from '../../../../services/workflow/question-options-parser';
import { readWorkflowFile } from '../../../../services/workflow/workflow-file-utils';
import type { WorkflowStatus } from '../../../../services/workflow/workflow-types';

const log = createLogger('routes:workflow:resume:operator-only');

type Selections = { questionId: string; selectedKey: string | null }[];

/** The question being answered and the pause that raised it. */
export interface OperatorOnlyAnswerInput {
  taskId: number;
  previousStatus: WorkflowStatus;
  selections: Selections;
  pause: { cause?: string | null; createdAt?: Date } | null;
}

/** Proof that the task may go back to `verify_done`. */
export interface VerifiedResume {
  /** Merged into the `question_resolved` and merge-hold metadata. / 判断根拠 */
  metadata: Record<string, unknown>;
  /** Records the merge hold; false means the caller must redispatch. / 保留の記録 */
  hold: () => Promise<boolean>;
}

const RESUMABLE = ['verify_done', 'plan_approved', 'in_progress'];
const HOLDABLE_TASK_STATUSES = ['todo', 'in-progress', 'in_progress'];
// NOTE: Dedicated questions have their own answer handling. Literal because
// importing split-exclusion for the constant pulls in its whole chain.
const DEDICATED_CAUSES = [
  PLAN_DECISION_QUESTION_CAUSE,
  'criteria_review_question',
  'screen_mock_question',
  'visual_direction_question',
];
const PASS_CAUSES = ['verify_passed_awaiting_ci', 'verify_awaiting_required_merge'];
const REPLAN_CAUSES = [
  'plan_revision_requested',
  'requirement_evidence_replan',
  'criteria_review_adopted',
  'plan_invalid_replan',
];
const INVALIDATING = new Map<string, string>([
  ...INVALIDATING_CAUSES,
  ...REPLAN_CAUSES.map((cause): [string, string] => [cause, 'replanned']),
]);
const RECORD_CAUSES = [...PASS_CAUSES, ...INVALIDATING.keys()];
const SHA_RE = /^[0-9a-f]{40}$/i;

type Refusal = { reason: string };
type Records = { saveAt: Date; passAt: Date; publishedHead: unknown; count: number };

function parseObject(raw: string | null | undefined): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Every question is answered and every picked option is operator-only with no plan impact. */
async function optionsEligible(taskId: number, selections: Selections): Promise<boolean> {
  const content = await readWorkflowFile(taskId, 'question');
  const questions = content ? (parseQuestionOptionsBlock(content)?.questions ?? []) : [];
  const selected = matchQuestionSelections(content, selections);
  const answered = new Set(selected.map(({ question }) => question.id));
  return (
    questions.length > 0 &&
    selected.length === selections.length &&
    questions.every((q) => answered.has(q.id)) &&
    selected.every(
      ({ option }) => option.requiresOperatorAction === true && option.planImpact === 'none',
    )
  );
}

/** The verification passed before the question and nothing recorded since undoes it. */
async function readRecords(taskId: number, askedAt: Date): Promise<Records | Refusal> {
  // NOTE: Not capped — a `take` could drop an invalidating row.
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: { in: RECORD_CAUSES } },
    orderBy: { createdAt: 'asc' },
    select: { cause: true, createdAt: true, metadata: true },
  });
  const newestFirst = [...rows].reverse();
  const saveAt = newestFirst.find((r) => r.cause === 'file_saved:verify')?.createdAt ?? new Date(0);
  const sinceSave = rows.filter((r) => r.createdAt >= saveAt);
  const passes = sinceSave.filter((r) => PASS_CAUSES.includes(r.cause ?? ''));
  if (passes.length === 0) return { reason: 'no_verification_pass' };
  const passAt = passes[0].createdAt;
  if (passAt >= askedAt) return { reason: 'question_before_pass' };
  if (sinceSave.some((r) => r.cause === 'verify_repair')) return { reason: 'verify_repair' };
  for (const row of rows) {
    const reason = row.createdAt >= passAt ? INVALIDATING.get(row.cause ?? '') : undefined;
    if (reason) return { reason };
  }
  const published = newestFirst.find(
    (r) => r.cause === 'verify_passed_awaiting_ci' && r.createdAt >= saveAt,
  );
  return {
    saveAt,
    passAt,
    publishedHead: parseObject(published?.metadata).publishedHead,
    count: rows.length,
  };
}

/** The head the verification covered: the published one, else the local auto-commit. */
async function readBaseline(
  taskId: number,
  records: Records,
): Promise<{ head: string; headSource: 'published' | 'auto_commit' } | null> {
  let head = records.publishedHead;
  let headSource: 'published' | 'auto_commit' = 'published';
  // A recorded published head that does not match must not fall back to the commit log.
  if (head == null) {
    const commit = await prisma.activityLog.findFirst({
      where: {
        taskId,
        action: 'auto_commit_created',
        createdAt: { gte: records.saveAt, lte: records.passAt },
      },
      orderBy: { createdAt: 'desc' },
      select: { metadata: true },
    });
    head = parseObject(commit?.metadata).hash;
    headSource = 'auto_commit';
  }
  return typeof head === 'string' && SHA_RE.test(head) ? { head, headSource } : null;
}

/** git / gh: the PR and the worktree both still hold exactly `head`. */
async function checkLiveHead(
  taskId: number,
  head: string,
): Promise<{ prNumber: number } | Refusal> {
  const [checks, publish] = await Promise.all([
    import('../../../../services/workflow/auto-merge-checks'),
    import('../../../../services/workflow/ci-repair-round/publish-target'),
  ]);
  const target = await publish.resolvePublishTarget(taskId);
  if (!target) return { reason: 'target_unresolved' };
  const prHead = await checks.readHeadSha(target.cwd, target.prNumber);
  if (!prHead) return { reason: 'pr_head_unreadable' };
  if (prHead !== head) return { reason: 'head_changed' };
  const branch = (
    await publish.defaultGitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], target.cwd)
  ).trim();
  if (branch !== target.branch) return { reason: 'worktree_off_branch' };
  const git = await publish.readLiveGitState(target.cwd, target.branch);
  if (git.localHead == null || git.dirtyCount == null) return { reason: 'worktree_unreadable' };
  if (git.localHead !== prHead || git.dirtyCount !== 0) return { reason: 'unpublished_changes' };
  return { prNumber: target.prNumber };
}

/** Conditions after the options matched, cheapest first. */
async function prove(taskId: number, askedAt: Date): Promise<Record<string, unknown> | Refusal> {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { status: true, haltReason: true },
  });
  // A halted task gets a later halt-release row, which would hide the merge hold.
  if (!task || !HOLDABLE_TASK_STATUSES.includes(task.status) || task.haltReason) {
    return { reason: 'task_not_holdable' };
  }
  const [{ resolveAutomationPolicy, resolveLandingMode }, { shouldDeferCompletionForCi }] =
    await Promise.all([
      import('../../../../services/workflow/automation-policy'),
      import('../../../../services/workflow/completion-gate'),
    ]);
  const policy = await resolveAutomationPolicy(
    prisma as unknown as Parameters<typeof resolveAutomationPolicy>[0],
    taskId,
  );
  if (!shouldDeferCompletionForCi(resolveLandingMode(policy))) {
    return { reason: 'not_merge_watched' };
  }
  const records = await readRecords(taskId, askedAt);
  if ('reason' in records) return records;
  if (await hasUnresolvedLateFailVerify(taskId)) return { reason: 'late_fail_verify' };
  const baseline = await readBaseline(taskId, records);
  if (!baseline) return { reason: 'baseline_unknown' };
  const live = await checkLiveHead(taskId, baseline.head);
  if ('reason' in live) return live;
  // A verify save or publication can be recorded while git / gh were being read.
  const after = await readRecords(taskId, askedAt);
  if ('reason' in after) return after;
  if (after.count !== records.count) return { reason: 'records_changed' };
  return { operatorOnlyVerified: { ...baseline, prNumber: live.prNumber } };
}

async function holdVerified(taskId: number, metadata: Record<string, unknown>): Promise<boolean> {
  try {
    const { holdForRequiredMerge } =
      await import('../../../../services/workflow/required-merge-hold');
    const held = await holdForRequiredMerge({
      taskId,
      fromStatus: 'verify_done',
      source: 'operator-only-answer',
      metadata,
    });
    if (!held) log.warn({ taskId }, '[operator-only] Merge hold refused — redispatching instead');
    return held;
  } catch (err) {
    log.warn({ err, taskId }, '[operator-only] Merge hold failed — redispatching instead');
    return false;
  }
}

/**
 * Judge an operator-only answer. Call BEFORE the task status moves.
 *
 * @param input - Task, pre-question status, picks and pause. / 回答と質問
 * @returns Proof and the hold to record afterwards, or null to keep the old route
 *   (also on any read failure). / 検証済みに戻せるなら根拠と保留、それ以外は null
 */
export async function judgeOperatorOnlyAnswer(
  input: OperatorOnlyAnswerInput,
): Promise<VerifiedResume | null> {
  const { taskId, previousStatus, selections, pause } = input;
  try {
    const askedAt = pause?.createdAt;
    if (!askedAt || DEDICATED_CAUSES.includes(pause.cause ?? '')) return null;
    if (!RESUMABLE.includes(previousStatus) || selections.length === 0) return null;
    if (!(await optionsEligible(taskId, selections))) return null;
    const proof = await prove(taskId, askedAt);
    if ('reason' in proof) {
      log.info({ taskId, reason: proof.reason }, '[operator-only] Keeping the pre-question route');
      return null;
    }
    log.info(
      { taskId, previousStatus, ...proof },
      '[operator-only] Verified and unchanged — resuming to verify_done instead',
    );
    return { metadata: proof, hold: () => holdVerified(taskId, proof) };
  } catch (err) {
    log.warn({ err, taskId }, '[operator-only] Could not judge — keeping the pre-question route');
    return null;
  }
}
