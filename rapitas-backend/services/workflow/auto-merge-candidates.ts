/**
 * auto-merge-candidates
 *
 * Finds the tasks whose open, task-linked PRs are eligible for CI-gated
 * auto-merge (or staged CI-green completion) this tick. NOT responsible for
 * evaluating checks or merging — that is the AutoMergeWatcher's job.
 */
import { existsSync } from 'node:fs';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { resolveAutomationPolicy, isStagedCompletionEnabled } from './automation-policy';
import { resolveTaskForAutoMerge } from '../task/task-resolver';
import { decideTerminalState } from './auto-merge-exhaustion';
import { notify } from './auto-merge-notify';
import { resolveIntegrationId } from '../github/pr-link';
import { findScopedOpenPr } from '../github/pr-lookup';
import { AWAITING_REQUIRED_MERGE_CAUSE } from './required-merge-hold';
import { isGithubOutageHoldActive } from './github-outage/state';
import type { OwnerRepoString } from '../github/owner-repo';
import {
  defaultCandidateDeps,
  linkOf,
  type CandidateDeps,
  type PrLink,
} from './auto-merge-candidate-link';

/** The later of two optional dates. */
function latestDate(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

const log = createLogger('workflow:auto-merge-candidates');

/**
 * Retry a previously `auto_merge_blocked` PR until this many blocks accumulate
 * WITHIN {@link BLOCK_RETRY_WINDOW_MS}, then back off (avoids re-notifying every
 * tick on a PR that genuinely cannot merge). Each failed merge records one more
 * block. The window matters: an ALL-TIME count permanently stranded a PR that
 * was transiently un-mergeable hours ago but is mergeable now (observed: PR #256
 * / task 316, MERGEABLE but blocked=3 from an earlier troubled period, never
 * auto-merged). Counting only recent blocks lets a now-mergeable PR recover
 * while a still-stuck PR keeps re-accumulating blocks and stays backed off —
 * until the ALL-TIME escape valve in auto-merge-exhaustion parks it for good.
 */
const MAX_BLOCK_RETRIES = 3;
/** Only `auto_merge_blocked` marks newer than this count toward the budget. */
const BLOCK_RETRY_WINDOW_MS = 30 * 60_000;

/** A task whose PR is waiting on CI before auto-merge / CI-green completion. */
export interface Candidate {
  taskId: number;
  taskTitle: string;
  prNumber: number;
  baseBranch: string;
  cwd: string;
  threshold: number;
  completedAt: Date | null;
  /**
   * When this wait for CI began: the latest merge hold, else completedAt.
   * NOTE: completedAt alone can be from an earlier round — task 521's CI was
   * declared a timeout on the first tick (2026-11-21).
   */
  waitSince?: Date | null;
  /** `merge`: merge on CI green, then complete. `pr`: complete on CI green (no merge). */
  mode: 'merge' | 'pr';
  /**
   * The GitHubIntegration of the PR row this candidate was selected from. With
   * `prNumber` it names the one PR; the mirror sync and conflict lookup use it
   * instead of re-deriving the repo from cwd (task 1537).
   */
  integrationId: number;
  /** `owner/repo` of that row, passed to gh as `--repo` (task 1537). */
  repository: OwnerRepoString;
}

/**
 * Find tasks whose linked PR is open, that opted into auto-merge, and that are
 * not terminally resolved or parked. Bounded by the (small) set of open linked PRs.
 *
 * @returns Candidates for this tick. / 今tickの候補
 */
export async function findCandidates(
  deps: CandidateDeps = defaultCandidateDeps,
): Promise<Candidate[]> {
  // Two link sources. pr-link.ts sets BOTH GitHubPullRequest.linkedTaskId AND the
  // Task.githubPrId fallback, but rows pulled in by a webhook sync (or created
  // when integration resolution failed at link time) have a NULL linkedTaskId
  // while task.githubPrId is still set. The watcher used to query only
  // linkedTaskId, so those PRs were invisible and never auto-merged (observed:
  // #211-#215, all CLEAN/MERGEABLE, linkedTaskId=null but task.githubPrId set).
  const links = new Map<number, PrLink>();
  const integrationSelect = { select: { ownerName: true, repositoryName: true } } as const;

  const openPrs = await prisma.gitHubPullRequest.findMany({
    where: { state: 'open', linkedTaskId: { not: null } },
    select: {
      prNumber: true,
      baseBranch: true,
      linkedTaskId: true,
      integrationId: true,
      integration: integrationSelect,
    },
  });
  for (const pr of openPrs) {
    const link = linkOf(pr.prNumber, pr);
    if (pr.linkedTaskId != null && link && !links.has(pr.linkedTaskId)) {
      links.set(pr.linkedTaskId, link);
    }
  }

  // Fallback: tasks carrying a githubPrId whose PR row is not linkedTaskId-linked.
  // Only adopt one when an OPEN local PR row for that number exists in the
  // TASK'S OWN repo — prNumber alone collides across the repos sharing this
  // table, and an unscoped lookup adopted another project's same-numbered PR
  // (observed: task 491 / tripla mis-adopting the converter repo's #7, which
  // also mis-fired the duplicate_open_prs notification).
  type PrTaskRow = {
    id: number;
    githubPrId: number | null;
    workingDirectory: string | null;
    theme: { repositoryUrl: string | null; workingDirectory: string | null } | null;
  };
  const prTasks = await prisma.task
    .findMany({
      where: { githubPrId: { not: null } },
      select: {
        id: true,
        githubPrId: true,
        workingDirectory: true,
        theme: { select: { repositoryUrl: true, workingDirectory: true } },
      },
    })
    .catch(() => [] as PrTaskRow[]);
  // Memoized per tick so resolveIntegrationId's git-subprocess fallback runs at
  // most once per distinct repo hint, not once per task (with a theme
  // repositoryUrl set it never spawns a subprocess at all).
  const integrationIdMemo = new Map<string, number | null>();
  for (const t of prTasks) {
    if (t.githubPrId == null) continue;
    const existing = links.get(t.id);
    const repositoryUrl = t.theme?.repositoryUrl ?? null;
    const wd = t.workingDirectory ?? t.theme?.workingDirectory ?? null;
    const memoKey = `${repositoryUrl ?? ''}|${wd ?? ''}`;
    let integrationId: number | null;
    if (integrationIdMemo.has(memoKey)) {
      integrationId = integrationIdMemo.get(memoKey) ?? null;
    } else {
      integrationId = await resolveIntegrationId(prisma, repositoryUrl, wd).catch(() => null);
      integrationIdMemo.set(memoKey, integrationId);
    }
    if (integrationId == null) {
      // Fail-closed: skipping is recoverable next tick; adopting another
      // repo's PR could feed the watcher a wrong merge target.
      log.warn(
        { taskId: t.id, prNumber: t.githubPrId },
        "[auto-merge] Could not resolve this task's GitHub integration — skipping its githubPrId fallback rather than risking another repo's same-numbered PR",
      );
      continue;
    }
    // The same PR is the same (integrationId, prNumber) — a same number in another repo is not.
    if (existing && existing.prNumber === t.githubPrId && existing.integrationId === integrationId)
      continue;
    const row = await findScopedOpenPr(prisma, integrationId, t.githubPrId, {
      baseBranch: true,
      integrationId: true,
      linkedTaskId: true,
      integration: integrationSelect,
    }).catch(() => null);
    if (!row) continue;
    // A row already linked to another task belongs to that task (task 1537).
    if (row.linkedTaskId != null && row.linkedTaskId !== t.id) continue;
    const fallback = linkOf(t.githubPrId, row);
    if (!fallback) continue;
    if (existing) {
      // The task has TWO open PRs (a re-run created a fresh PR while the old one
      // stayed open — observed: task 322 with #260 AND #262). Task.githubPrId is
      // written at PR creation, so it names the LATEST PR; watch that one instead
      // of an arbitrary linkedTaskId row (which map order made the OLDER PR).
      // Notify once ever (not on the 4h cooldown) so the user can close the stale PR.
      const already = await prisma.notification
        .findFirst({ where: { type: 'duplicate_open_prs', link: `/tasks/${t.id}` } })
        .catch(() => null);
      if (!already) {
        await notify({
          taskId: t.id,
          type: 'duplicate_open_prs',
          title: '同一タスクに複数のopen PR',
          message: `タスク#${t.id} にPR #${existing.prNumber} と #${t.githubPrId} が両方openです。最新の #${t.githubPrId} を自動マージ対象にします。古い #${existing.prNumber} は手動でcloseしてください。`,
        });
      }
    }
    links.set(t.id, fallback);
  }

  const out: Candidate[] = [];
  // Per tick: one `git remote` read per directory, however many candidates share it.
  const checkoutRepoMemo = new Map<string, Promise<OwnerRepoString | null>>();
  const repoOf = (dir: string) => {
    let hit = checkoutRepoMemo.get(dir);
    if (!hit) {
      hit = deps.checkoutRepository(dir).catch(() => null);
      checkoutRepoMemo.set(dir, hit);
    }
    return hit;
  };
  for (const [taskId, link] of links) {
    const task = await resolveTaskForAutoMerge(taskId);
    if (!task) continue;

    const staged = isStagedCompletionEnabled();
    const isCompleted = task.status === 'done' || task.status === 'completed';
    // The task is still in-progress at verify_done while its PR's CI runs:
    // always for `merge` mode (a merge outcome must always be confirmed), and
    // for `pr` mode only while task 948's RAPITAS_STAGED_COMPLETION escape
    // hatch is enabled (the default) — completion-gate.ts's
    // shouldDeferCompletionForCi honors the same flag for the forward
    // (verify_done → completed) decision, so an operator who disables it must
    // see this watcher agree rather than keep waiting on CI that will never
    // gate completion.
    const policy = await resolveAutomationPolicy(prisma, taskId).catch(() => null);
    const isAwaitingCi =
      (policy?.autoMergePR === true || (staged && policy?.autoCreatePR === true)) &&
      task.workflowStatus === 'verify_done' &&
      ['in-progress', 'in_progress'].includes(task.status);
    if (!isCompleted && !isAwaitingCi) continue;

    // merge mode when auto-merge is requested (as before, this also re-admits
    // already-`done` tasks so a missed merge self-heals). pr mode (complete on
    // CI green, no merge) only for a task the watcher is actively awaiting —
    // an already-`done` pr-only task never re-enters here regardless of the
    // staged flag: it either completed synchronously before task 950/948 (no
    // CI-completion transition to recognise) or CI already confirmed green
    // under the current logic, so admitting it would sweep every pre-existing
    // completed PR task into the CI-failure/conflict machinery it never
    // opted into.
    const mode: 'merge' | 'pr' | null = policy?.autoMergePR
      ? 'merge'
      : isAwaitingCi && policy?.autoCreatePR
        ? 'pr'
        : null;
    if (!mode) continue;

    // gh pr checks/merge/update-branch are GitHub-API calls — they only need a
    // valid local clone (for the remote), NOT the task's own worktree. A DONE
    // task's worktree is usually already cleaned up, so its workingDirectory no
    // longer exists on disk; running gh there fails with a spawn error that
    // surfaces as "Failed to read PR checks" every tick and the PR NEVER
    // auto-merges (observed: #257/#258/#259 mergeable yet stuck; #259 merged
    // instantly by hand from the primary checkout). Pick the first directory that
    // still EXISTS: the worktree if present, else the theme's stable primary
    // checkout, else the backend's own cwd.
    // Task 1537: the directory must also be a checkout OF the selected PR's
    // repository — the CI and local checks run there, and another checkout's
    // results must never permit this PR's merge.
    let cwd: string | undefined;
    for (const d of [task.workingDirectory, task.theme?.workingDirectory, process.cwd()]) {
      if (d && existsSync(d) && (await repoOf(d)) === link.repository) {
        cwd = d;
        break;
      }
    }
    if (!cwd) {
      log.warn(
        { taskId, prNumber: link.prNumber, repository: link.repository },
        '[auto-merge] No checkout of the PR repository found — holding the candidate until the next tick',
      );
      continue;
    }

    // Terminally resolved (merged / CI-completed) or parked exhausted — skip.
    // A parked candidate is re-admitted only when its PR head commit changed.
    const terminal = await decideTerminalState(taskId, link.prNumber, cwd);
    if (terminal.skip) {
      if (terminal.kind === 'exhausted_now') {
        await notify({
          taskId,
          type: 'auto_merge_exhausted',
          title: '自動マージ停止（再試行上限）',
          message: `PR #${link.prNumber} の自動マージ再試行が上限に達したため停止しました。新しいコミットがpushされると自動で再開します。`,
        });
      }
      continue;
    }

    // Previously blocked: retry (the block may have been transient — e.g. a
    // wrong-base conflict since retargeted) until the budget is spent. Count only
    // RECENT blocks so a PR that was stuck hours ago but is mergeable now is not
    // stranded forever (see BLOCK_RETRY_WINDOW_MS).
    const blocked = await prisma.workflowTransition
      .count({
        where: {
          taskId,
          cause: 'auto_merge_blocked',
          createdAt: { gte: new Date(Date.now() - BLOCK_RETRY_WINDOW_MS) },
        },
      })
      .catch(() => 0);
    // NOTE: task 1731 — a PR held for a GitHub outage stays a candidate so it is re-checked after.
    if (blocked >= MAX_BLOCK_RETRIES && !isGithubOutageHoldActive(taskId)) continue;

    const held = await prisma.workflowTransition
      .findFirst({
        where: { taskId, cause: AWAITING_REQUIRED_MERGE_CAUSE },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null);
    const waitSince = latestDate(task.completedAt, held?.createdAt ?? null);

    const cfg = await prisma.agentExecutionConfig
      .findUnique({ where: { taskId }, select: { mergeCommitThreshold: true } })
      .catch(() => null);

    out.push({
      taskId,
      taskTitle: task.title,
      prNumber: link.prNumber,
      // Prefer the PR's OWN synced base branch (real GitHub data); when that's
      // unavailable, fall back to the THEME's configured default branch rather
      // than a hardcoded 'develop' — themes on a different default (e.g. main)
      // would otherwise get a conflict-resolution instruction merging the wrong
      // branch. 'develop' is only the last-resort default, matching Theme's own
      // schema default so this never invents an assumption the schema doesn't.
      baseBranch: link.baseBranch || task.theme?.defaultBranch || 'develop',
      cwd,
      threshold: cfg?.mergeCommitThreshold ?? 5,
      completedAt: task.completedAt,
      waitSince,
      mode,
      integrationId: link.integrationId,
      repository: link.repository,
    });
  }
  return out;
}
