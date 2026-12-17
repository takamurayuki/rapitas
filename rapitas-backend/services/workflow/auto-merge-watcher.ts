/**
 * Auto-Merge Watcher
 *
 * Merges the PR of a completed task that opted into auto-merge
 * (AgentExecutionConfig.autoMergePR) — but ONLY after the PR's GitHub CI checks
 * are green ("検証通過＋動作も問題なし"). A CI-red PR is left open for review and
 * the task is flagged. NOT responsible for creating the PR (that is the
 * workflow auto-commit path) — only for the CI-gated merge step.
 *
 * Candidate discovery lives in auto-merge-candidates; check/merge-state reads in
 * auto-merge-checks; exhausted-budget parking (with head-change resume) in
 * auto-merge-exhaustion; CI-failure handling (update-branch, no-diff parking,
 * bounded self-repair) in auto-merge-ci-failure; conflict filing and the
 * merge/completion step in auto-merge-steps; red CodeQL alerts in
 * code-scanning. This file owns the tick loop and the merge decisions.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { blockingChecks } from './auto-merge-checks';
import { findCandidates, type Candidate } from './auto-merge-candidates';
import { canContinueAutoMerge } from './auto-merge-task-guard';
import { recoverMergedTasks } from './auto-merge-recovery';
import { checkBaselineDrift } from './auto-merge-baseline-drift';
import { reapStalePrs } from './stale-pr-reaper';
import { reconcilePrStates } from './pr-state-reconciler';
import { recordGuardRefusal } from './auto-merge-steps/hold-record';
import { outageHoldsCandidate, rememberGithubOutageCandidates } from './github-outage/gate';
import { observeGithubOutageAndResume } from './github-outage/tick';
import { processCandidate, type Verdict } from './auto-merge/process-candidate';
import { runCandidate } from './auto-merge/run-candidate';
import { settleTerminalPr } from './auto-merge/settle-closed-pr';
import { handleMergeConflict, markConflictResolved, mark } from './auto-merge-steps';
import { memoKey, pruneMemo } from './auto-merge/candidate-memo';

const log = createLogger('workflow:auto-merge-watcher');

/** Poll cadence. CI takes minutes, so a 60s tick is plenty. */
const POLL_INTERVAL_MS = 60_000;

/**
 * Auto-Merge Watcher singleton. Started at boot; ticks on an interval.
 */
export class AutoMergeWatcher {
  private static instance: AutoMergeWatcher;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  static getInstance(): AutoMergeWatcher {
    if (!AutoMergeWatcher.instance) AutoMergeWatcher.instance = new AutoMergeWatcher();
    return AutoMergeWatcher.instance;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), POLL_INTERVAL_MS);
    log.info('[auto-merge] Watcher started');
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Whether a tick (candidate evaluation / merge processing) is in flight.
   * The task-boundary restart governance consults this so a self-restart
   * never fires while a merge is mid-processing (quiescence condition c).
   * Ticks are short (12s-class), so a coinciding boundary is merely pushed
   * to the next one.
   *
   * @returns True while a tick is being processed / tick処理中はtrue
   */
  isMerging(): boolean {
    return this.ticking;
  }

  /** One pass: evaluate every candidate's CI and merge / block / wait. */
  async tick(): Promise<void> {
    if (this.ticking) return; // never overlap ticks
    this.ticking = true;
    try {
      // Runs BEFORE candidate discovery: findCandidates only walks OPEN PRs, so
      // a task whose PR merged while its completion write was lost is invisible
      // there forever. Recovering first also stops the same task from being
      // processed twice in one tick (task 895).
      const recovered = await recoverMergedTasks().catch((err) => {
        log.warn({ err }, '[auto-merge] Merged-task recovery failed');
        return [] as number[];
      });
      void checkBaselineDrift().catch(() => {}); // throttled + throwaway worktree; never blocks the tick
      // NOTE: task 1731 — observed BEFORE findCandidates: its 12-block give-up reads the episode.
      await observeGithubOutageAndResume();
      await import('./ci-repair-round/settle').then((m) => m.settleCiRepairRounds()).catch(() => 0);
      const candidates = (await findCandidates()).filter((c) => !recovered.includes(c.taskId));
      rememberGithubOutageCandidates(candidates);
      pruneMemo(new Set(candidates.map((c) => memoKey(c))));
      const blocking = blockingChecks(); // null = gates file unreadable: fail closed, merge nothing
      // Only candidates that really reach runCandidate: a guard- or outage-refused PR is not read
      // by the watcher, so the general reconciler must still be free to sync it.
      const handled: Candidate[] = [];
      for (const c of candidates) {
        try {
          if (!blocking) continue;
          let refusal = '';
          const onRefuse = (reason: string) => void (refusal = reason);
          if (!(await canContinueAutoMerge(c.taskId, { onRefuse }))) {
            if (refusal) await recordGuardRefusal(c, blocking, refusal);
            continue;
          }
          // NOTE: task 1731 — during a GitHub outage (or until the re-check after it) nothing in
          // process() may run: no ci_repair, budget, give-up, CI timeout or merge.
          if (await outageHoldsCandidate(c).catch(() => false)) continue;
          handled.push(c);
          // Before runCandidate, whose memo can skip an unchanged PR: a resolved conflict must still
          // be recorded so the CI-wait readers see the task as waiting again (task 1975).
          await markConflictResolved(c).catch(() => false);
          await runCandidate(c, blocking, {
            process: (cand, set) => this.process(cand, set),
            settle: (cand, state, baseRef) => settleTerminalPr(cand, state, {}, baseRef),
            onDirtyHold: async (cand) => {
              await handleMergeConflict(cand, 'held PR is DIRTY', mark);
            },
          });
        } catch (err) {
          log.warn({ err, taskId: c.taskId }, '[auto-merge] Candidate failed');
        }
      }
      // Stale-PR reaper (task 1061): close abandoned exhausted+conflicted
      // auto-PRs bounded at 3/tick. Never blocks the merge loop above.
      await reapStalePrs(prisma).catch((err) =>
        log.warn({ err }, '[auto-merge] Stale PR reap failed'),
      );
      // Read back the state of PRs closed OUTSIDE this app (stale bot, a human,
      // a deleted base branch) — nothing else syncs those, so 19 tasks kept
      // re-entering the loop above every tick for weeks (2026-09-28). Runs last
      // and bounded: it only ever makes the NEXT tick cheaper.
      await reconcilePrStates(prisma, {
        excludePrs: handled.map((c) => ({
          integrationId: c.integrationId,
          prNumber: c.prNumber,
        })),
      }).catch((err) => log.warn({ err }, '[auto-merge] PR state reconcile failed'));
    } catch (err) {
      log.error({ err }, '[auto-merge] Tick error');
    } finally {
      this.ticking = false;
    }
  }

  private process(c: Candidate, blocking: Set<string>): Promise<Verdict> {
    return processCandidate(c, blocking);
  }
}
