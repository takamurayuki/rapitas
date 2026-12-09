/**
 * auto-merge-recovery
 *
 * Recovers tasks whose PR is ALREADY merged on GitHub but whose local
 * completion write never landed (a lost CAS, a DB error, a crash between the
 * merge and the completion). `findCandidates` walks only OPEN PRs, so once the
 * PR closes such a task can never be rediscovered there — this is the path that
 * finds it.
 * Not responsible for merging anything: it never calls a mutating gh command,
 * and it completes a task only on GitHub's own MERGED verdict.
 */
import { existsSync } from 'node:fs';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { resolveAutomationPolicy } from './automation-policy';
import { canContinueAutoMerge } from './auto-merge-task-guard';
import { notify } from './auto-merge-notify';
import { verifierConfirmedForCompletion } from './verifier-completion-check';
import { completeWithRecord } from '../notes/deliverables/deliverable-completion';
import { resolveIntegrationId } from '../github/pr-link';
import { recoveryMissIsFresh, rememberRecoveryMiss } from './auto-merge/recovery-memo';
import { readAuthoritativeMergeState } from '../agents/orchestrator/git-operations/pr/pr-merge-ops';

const log = createLogger('workflow:auto-merge-recovery');

/**
 * Upper bound on tasks inspected per tick. The held set ("verified, PR on
 * record, merge outstanding") is normally single-digit; the cap only stops a
 * pathological backlog from issuing an unbounded number of `gh` calls in one
 * tick. Anything skipped is picked up by the next tick.
 */
const MAX_RECOVERY_SCAN = 50;

/** A task parked at verify_done whose recorded PR may already be merged. */
type HeldTask = {
  id: number;
  title?: string | null;
  githubPrId: number | null;
  workingDirectory: string | null;
  theme: { repositoryUrl: string | null; workingDirectory: string | null } | null;
};

/**
 * Whether a held task is the auto-filed conflict-resolution task for `prNumber`.
 * Such a task records the ORIGINAL task's PR in `githubPrId`, so the PR row's
 * `linkedTaskId` names that original task, not this one — without this
 * exception the merged PR could never complete the conflict task, which then
 * held the theme's single execution slot at verify_done (984/985/986,
 * 2026-09-20, PRs #632/#722/#742 already merged).
 *
 * @param prNumber - PR the held task recorded. / タスクが記録した PR 番号
 * @param title - Task title. / タスクタイトル
 * @returns True for `PR #<prNumber> の競合を解消` titles. / 競合解消タスクなら true
 */
export function isConflictResolutionTaskFor(
  prNumber: number,
  title: string | null | undefined,
): boolean {
  return new RegExp(`^PR #${prNumber} の競合を解消`).test(title ?? '');
}

/**
 * Pick a directory that still exists on disk to run the read-only `gh` call in.
 * A held task's worktree may already have been cleaned up, so fall back to the
 * theme's stable checkout and finally the backend's own cwd.
 *
 * @param t - Held task with its directory hints. / ディレクトリ候補を持つ保留タスク
 * @returns An existing directory, or null. / 実在するディレクトリ（無ければ null）
 */
function resolveCwd(t: HeldTask): string | null {
  return (
    [t.workingDirectory, t.theme?.workingDirectory, process.cwd()].find(
      (d): d is string => !!d && existsSync(d),
    ) ?? null
  );
}

/** Whether the merge of this PR was recorded by a CI-repair round; unreadable is "no". */
async function mergedDuringCiRepair(taskId: number, prNumber: number): Promise<boolean> {
  try {
    const { hasCiRepairMergeRecord } = await import('./ci-repair-round/merged-pr');
    return await hasCiRepairMergeRecord(taskId, prNumber);
  } catch (err) {
    log.warn({ err, taskId }, '[auto-merge-recovery] CI-repair merge record unreadable');
    return false;
  }
}

/**
 * Complete one held task when — and only when — GitHub reports its PR merged.
 *
 * @param t - Held task to evaluate. / 評価対象の保留タスク
 * @returns True when this task was completed here. / 完了させた場合 true
 */
async function recoverOne(t: HeldTask): Promise<boolean> {
  const prNumber = t.githubPrId;
  if (prNumber == null) return false;
  // NOTE: A not-merged answer is reused for 3 min; the watcher drops it when it sees the PR merged.

  // Only a REQUESTED merge is recoverable this way. Without autoMergePR the
  // task's completion point is elsewhere and a merged PR proves nothing here —
  // except for a CI-repair round recorded as merged (task 1863).
  const policy = await resolveAutomationPolicy(prisma, t.id).catch(() => null);
  if (policy?.autoMergePR !== true && !(await mergedDuringCiRepair(t.id, prNumber))) return false;

  const cwd = resolveCwd(t);
  if (!cwd) return false;

  // Repository scoping is mandatory: prNumber collides across the repos sharing
  // the GitHubPullRequest table, and completing a task from ANOTHER project's
  // same-numbered merged PR would be a silent false completion.
  const integrationId = await resolveIntegrationId(
    prisma,
    t.theme?.repositoryUrl ?? null,
    t.workingDirectory ?? t.theme?.workingDirectory ?? null,
  ).catch(() => null);
  if (integrationId == null) {
    log.warn(
      { taskId: t.id, prNumber },
      "[auto-merge-recovery] Could not resolve this task's GitHub integration — skipping rather than risking another repo's same-numbered PR",
    );
    return false;
  }
  const scopedPr = await prisma.gitHubPullRequest
    .findFirst({
      where: { integrationId, prNumber },
      select: {
        id: true,
        baseBranch: true,
        linkedTaskId: true,
        integration: { select: { ownerName: true, repositoryName: true } },
      },
    })
    .catch(() => null);
  if (!scopedPr) return false;
  const ownsPr = scopedPr.linkedTaskId === t.id || isConflictResolutionTaskFor(prNumber, t.title);
  if (
    !ownsPr ||
    !scopedPr.baseBranch ||
    !scopedPr.integration?.ownerName ||
    !scopedPr.integration.repositoryName
  )
    return false;
  const repository = `${scopedPr.integration.ownerName}/${scopedPr.integration.repositoryName}`;
  // Only after the repository is known: the memo is keyed by it, never by the bare PR number.
  if (recoveryMissIsFresh(t.id, prNumber, repository)) return false;

  // GitHub is the ONLY authority for "merged". A local row, a log line, or a
  // saved verify.md are not evidence (task 895).
  const remote = await readAuthoritativeMergeState(cwd, prNumber, repository);
  if (
    !remote ||
    remote.number !== prNumber ||
    remote.state !== 'MERGED' ||
    remote.baseRefName !== scopedPr.baseBranch ||
    typeof remote.mergedAt !== 'string' ||
    !Number.isFinite(Date.parse(remote.mergedAt))
  ) {
    // Only a valid answer for THIS PR that says OPEN is a stable miss; anything else is retried.
    if (remote && remote.number === prNumber && remote.state === 'OPEN')
      rememberRecoveryMiss(t.id, prNumber, repository);
    return false;
  }

  // Re-read the stop intent AFTER the network call: a task stopped meanwhile
  // must not be completed, even though its PR did land.
  if (!(await canContinueAutoMerge(t.id, { mergeLanded: true }))) return false;
  // NOTE: A merged PR proves the code landed, not that the verify verdict
  // counted — re-check the verifier and any open deferral; "could not check"
  // never completes (G2 routing1 re-review 3).
  if (!(await verifierConfirmedForCompletion(t.id, 'merge_recovery'))) return false;

  // Conditional write. Losing this race (a concurrent path completed it, a new
  // run moved the task on, the PR pointer changed) is a no-op, never an
  // overwrite of the newer state.
  // Notes stage 1: written with its deliverable record (mode recovery) in one transaction.
  const completed = await completeWithRecord(prisma as never, t.id, 'recovery', (db, at) =>
    db.task.updateMany({
      where: {
        id: t.id,
        githubPrId: prNumber,
        workflowStatus: 'verify_done',
        status: { in: ['in-progress', 'in_progress'] },
      },
      data: { status: 'done', workflowStatus: 'completed', completedAt: at, updatedAt: at },
    }),
  ).catch((err) => {
    log.warn({ err, taskId: t.id }, '[auto-merge-recovery] Completion write failed');
    return false;
  });
  if (!completed) return false;

  await prisma.gitHubPullRequest
    .updateMany({
      where: { integrationId, prNumber, state: 'open' },
      data: { state: 'merged', updatedAt: new Date() },
    })
    .catch(() => {});

  await recordTransition({
    taskId: t.id,
    fromStatus: 'verify_done',
    toStatus: 'completed',
    actor: 'system',
    cause: 'auto_merge_recovered',
    phase: 'verify',
    metadata: { prNumber, mergedAt: remote.mergedAt, baseRefName: remote.baseRefName },
  }).catch(() => {});

  await notify({
    taskId: t.id,
    type: 'auto_merge_success',
    title: '自動マージ完了',
    message: `PR #${prNumber} は既にマージ済みでしたが、タスクの完了記録が残っていませんでした。GitHub の MERGED 状態を確認のうえ完了にしました。`,
  }).catch(() => {});

  // Info: a person merging the PR by hand ends here by design (#1571).
  log.info(
    { taskId: t.id, prNumber, mergedAt: remote.mergedAt },
    '[auto-merge-recovery] PR was already merged on GitHub but the task was still held — completed from the authoritative merge state',
  );
  return true;
}

/**
 * Scan tasks held at verify_done with a recorded PR and complete the ones whose
 * PR GitHub already merged.
 *
 * @returns IDs of the tasks completed by this pass. / 今回完了させたタスクID
 */
export async function recoverMergedTasks(): Promise<number[]> {
  // Task 1863: first, so a round handed over here is completed by this same pass.
  try {
    const sweep = await import('./ci-repair-round/merged-pr-sweep');
    await sweep.resumeMergedCiRepairHandoffs();
  } catch (err) {
    log.warn({ err }, '[auto-merge-recovery] Merged CI-repair sweep failed');
  }

  const held = await prisma.task
    .findMany({
      where: {
        workflowStatus: 'verify_done',
        status: { in: ['in-progress', 'in_progress'] },
        githubPrId: { not: null },
      },
      select: {
        id: true,
        title: true,
        githubPrId: true,
        workingDirectory: true,
        theme: { select: { repositoryUrl: true, workingDirectory: true } },
      },
      orderBy: { updatedAt: 'asc' },
      take: MAX_RECOVERY_SCAN,
    })
    .catch((err) => {
      log.warn({ err }, '[auto-merge-recovery] Held-task scan failed');
      return [] as HeldTask[];
    });

  const recovered: number[] = [];
  for (const t of held) {
    try {
      if (await recoverOne(t)) recovered.push(t.id);
    } catch (err) {
      log.warn({ err, taskId: t.id }, '[auto-merge-recovery] Recovery attempt failed');
    }
  }
  return recovered;
}
