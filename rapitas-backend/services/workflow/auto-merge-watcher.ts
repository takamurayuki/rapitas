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
import { handleCiFailure } from './auto-merge-ci-failure';
import { splitRedChecks, handleCancelledChecks } from './auto-merge-cancelled-checks';
import {
  blockingChecks,
  evaluateAutoMergeChecks,
  readPrChecks,
  readMergeState,
  readIsDraft,
} from './auto-merge-checks';
import { findCandidates, type Candidate } from './auto-merge-candidates';
import { canContinueAutoMerge } from './auto-merge-task-guard';
import { recoverMergedTasks } from './auto-merge-recovery';
import { evaluatePreMergeGate, RATCHET_CHECK_NAME } from './auto-merge-premerge-gate';
import { checkBaselineDrift } from './auto-merge-baseline-drift';
import { reapStalePrs } from './stale-pr-reaper';
import { reconcilePrStates } from './pr-state-reconciler';
import { readyPullRequest } from '../agents/orchestrator/git-operations/pr/pr-draft-ops';
import { resolveDraftHold } from './auto-merge-draft-promotion';
import { handlePendingTimeout } from './auto-merge-pending-timeout';
import { handleGreenPr, handleMergeConflict, mark } from './auto-merge-steps';
import { recordAutoMergeHold, recordGuardRefusal } from './auto-merge-steps/hold-record';
import { collectCodeqlRepair, CODEQL_CHECK_NAME } from './code-scanning';
import { outageHoldsCandidate, rememberGithubOutageCandidates } from './github-outage/gate';
import { observeGithubOutageAndResume } from './github-outage/tick';

const log = createLogger('workflow:auto-merge-watcher');

/** Poll cadence. CI takes minutes, so a 60s tick is plenty. */
const POLL_INTERVAL_MS = 60_000;

/** DIRTY-conflict handler injected into the CI-failure and green-PR steps. */
const tryHandleConflict = (c: Candidate, reason?: string) => handleMergeConflict(c, reason, mark);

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
      const blocking = blockingChecks(); // null = gates file unreadable: fail closed, merge nothing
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
          await this.process(c, blocking);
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
      await reconcilePrStates(prisma).catch((err) =>
        log.warn({ err }, '[auto-merge] PR state reconcile failed'),
      );
    } catch (err) {
      log.error({ err }, '[auto-merge] Tick error');
    } finally {
      this.ticking = false;
    }
  }

  private async process(c: Candidate, blocking: Set<string>): Promise<void> {
    const checks = await readPrChecks(c.cwd, c.prNumber);
    if (checks === null) return; // transient gh error — retry next tick

    let state = evaluateAutoMergeChecks(checks, blocking);
    // Captured BEFORE the no-CI fallback below can upgrade `unknown` to `pass`:
    // only this value means blocking checks actually ran and passed, which is
    // what the draft-promotion decision needs to distinguish.
    const ciVerified = state === 'pass';

    // No blocking CI checks reported (e.g. the branch has no CI configured, or only
    // advisory checks ran). 'unknown' would wait for CI that never arrives and then
    // time out → auto_merge_blocked, so a CLEAN, mergeable PR would never merge.
    // Defer to GitHub's authoritative merge state: only when GitHub itself reports
    // CLEAN (nothing blocking) do we treat it as pass. BLOCKED/BEHIND/DIRTY/UNKNOWN
    // keep waiting, so this never merges past a real pending/failed required check.
    if (state === 'unknown') {
      const ghState = await readMergeState(c.cwd, c.prNumber);
      if (ghState === 'CLEAN') {
        state = 'pass';
        log.info(
          { taskId: c.taskId, prNumber: c.prNumber },
          '[auto-merge] No blocking CI checks; GitHub merge state CLEAN — treating as pass',
        );
      } else if (ghState === 'DIRTY' && c.mode === 'merge') {
        // A real merge conflict with no CI to wait on. Without this branch an
        // auto-run PR (which usually has NO CI configured) sits at 'unknown'
        // forever: the conflict path below is reached ONLY via state==='pass' →
        // mergePullRequest, so handleMergeConflict never runs and no resolution
        // task is ever filed (the user-reported "conflict auto-resolve does
        // nothing"). A conflict never clears by waiting — file the resolution task
        // now; a later tick re-merges once it pushes the fix and the PR goes CLEAN.
        log.info(
          { taskId: c.taskId, prNumber: c.prNumber },
          '[auto-merge] No blocking CI checks; GitHub merge state DIRTY — auto-filing conflict resolution',
        );
        if (await tryHandleConflict(c, 'merge state DIRTY (no CI checks)')) return;
        await mark(c.taskId, 'auto_merge_blocked', 'conflict unresolved (DIRTY, no CI)');
        return;
      }
    }

    // `CodeQL` is not a blocking check, so its red never shows in `state`. Read
    // it before the draft/gate/mode branches: pr mode completes on green.
    if (ciVerified) {
      const codeql = await collectCodeqlRepair(c, checks);
      if (codeql.kind === 'head_changed') return;
      if (codeql.kind === 'repair') {
        // Re-checked: reading the alerts takes long enough for a stop to land.
        if (await canContinueAutoMerge(c.taskId)) {
          await handleCiFailure(c, [CODEQL_CHECK_NAME], tryHandleConflict, codeql.section);
        }
        return;
      }
    }

    // Which check held a green PR on THIS pass, for the log and the CI timeout.
    let held: { reason: string; detail: string } | null = null;

    // Draft PRs (task 1099: `unknown` verdict) must never merge or complete —
    // this is the final backstop before EITHER the CI-green path above or the
    // no-CI+mergeState-CLEAN fallback path reaches 'pass'; both converge here.
    // Fail-closed: a read failure (null) holds exactly like draft===true, so
    // "could not tell" never gets treated as "not draft".
    if (state === 'pass') {
      const draft = await readIsDraft(c.cwd, c.prNumber);
      if (draft !== false) {
        // A draft held here used to stay held FOREVER: promotion happened only
        // at publication time, for a verdict that was already `pass`, so a PR
        // opened draft because local verification was inconclusive never
        // advanced even once CI proved it green (temporaid PR #1, 2026-10-11).
        let promoted = false;
        const stillHeld = await resolveDraftHold({
          cwd: c.cwd,
          prNumber: c.prNumber,
          taskId: c.taskId,
          draft,
          ciVerified,
          markReady: async (cwd, pr) => (promoted = await readyPullRequest(cwd, pr)),
          log,
        });
        if (stillHeld) {
          state = 'pending';
          const detail = `draft=${draft} ciVerified=${ciVerified} promoted=${promoted}`;
          held = { reason: 'draft', detail };
          await recordAutoMergeHold(c, held.reason, held.detail);
        }
      }
    }

    // Never trust 'pass' until the required workflows finished on the head SHA and
    // (merge mode) the ratchet holds on the merge ref — PR #707 slipped through the
    // no-checks path above with file-size never run (task 1021).
    if (state === 'pass') {
      const gate = await evaluatePreMergeGate(c.cwd, c.prNumber, {
        localRatchet: c.mode === 'merge',
        // Lets the required-workflow check ignore advisory jobs (task 1145).
        blocking,
      });
      if (!gate.ok) {
        log.info(
          { taskId: c.taskId, prNumber: c.prNumber, ...gate },
          '[auto-merge] Pre-merge gate held the PR',
        );
        if (gate.reason === 'ratchet_violation') {
          await handleCiFailure(c, [RATCHET_CHECK_NAME], tryHandleConflict);
          return;
        }
        state = 'pending'; // waits, and still reaches the CI-timeout path below
        held = { reason: gate.reason, detail: gate.detail };
        await recordAutoMergeHold(c, held.reason, held.detail);
      }
    }

    if (state === 'pass') {
      await handleGreenPr(c, tryHandleConflict);
      return;
    }

    if (state === 'fail') {
      // Delegated: base update for BEHIND branches, DIRTY-conflict delegation
      // (via the injected conflict handler), no-diff parking, and the
      // bounded CI self-repair bounce all live in auto-merge-ci-failure.
      // A CANCELLED check is infrastructure (superseded push, manual stop,
      // timeout-minutes kill), not a defect: rerun it rather than send an
      // implementer after an unbroken diff (task 1145, 2026-10-07).
      const { failed, cancelled } = splitRedChecks(checks, blocking);
      let red = failed;
      if (failed.length === 0) {
        const pending = checks.filter((ch) => blocking.has(ch.name) && ch.bucket === 'pending');
        const rest = await handleCancelledChecks(c, cancelled, pending);
        if (!rest) return; // re-run dispatched, or waiting on the run / a runner
        red = rest;
      }
      const failedChecks = red.map((ch) => ch.name);
      // A red `CodeQL` adds its alerts but not its name: the env rerun and the
      // base attribution compare names against the blocking checks.
      const codeql = await collectCodeqlRepair(c, checks);
      if (codeql.kind === 'head_changed') return;
      if (codeql.kind !== 'none' && !(await canContinueAutoMerge(c.taskId))) return;
      const alerts = codeql.kind === 'repair' ? codeql.section : undefined;
      await handleCiFailure(c, failedChecks, tryHandleConflict, alerts);
      return;
    }

    // pending / unknown — wait; past the window, confirm the PR is still open first.
    const waitDetail = held
      ? `held: ${held.reason}: ${held.detail}`
      : `CI checks not finished: state=${state}`;
    await handlePendingTimeout(c, { mark }, waitDetail);
  }
}
