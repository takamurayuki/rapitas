/**
 * process-candidate
 *
 * Evaluates ONE auto-merge candidate (CI state → draft → pre-merge gate → merge / fail / wait)
 * and reports how the evaluation ended, so the caller can decide whether the next ticks may skip it.
 * NOT responsible for ticking, memoizing or settling closed PRs.
 */
import { createLogger } from '../../../config/logger';
import { handleCiFailure } from '../auto-merge-ci-failure';
import { splitRedChecks, handleCancelledChecks } from '../auto-merge-cancelled-checks';
import {
  evaluateAutoMergeChecks,
  readPrChecks,
  readMergeState,
  readIsDraft,
} from '../auto-merge-checks';
import type { Candidate } from '../auto-merge-candidates';
import { canContinueAutoMerge } from '../auto-merge-task-guard';
import { evaluatePreMergeGate, RATCHET_CHECK_NAME } from '../auto-merge-premerge-gate';
import { readyPullRequest } from '../../agents/orchestrator/git-operations/pr/pr-draft-ops';
import { resolveDraftHold } from '../auto-merge-draft-promotion';
import { forgetHead } from '../auto-merge-head-watch';
import { handlePendingTimeout } from '../auto-merge-pending-timeout';
import { handleGreenPr, handleMergeConflict, mark } from '../auto-merge-steps';
import { recordAutoMergeHold } from '../auto-merge-steps/hold-record';
import { collectCodeqlRepair, CODEQL_CHECK_NAME } from '../code-scanning';
import { isGreenButBehind, judgeProjectChecks } from './project-checks';

const log = createLogger('workflow:auto-merge-watcher');

/** DIRTY-conflict handler injected into the CI-failure and green-PR steps. */
const tryHandleConflict = (c: Candidate, reason?: string) => handleMergeConflict(c, reason, mark);

/**
 * How an evaluation ended. hold: waiting, nothing to do until GitHub changes;
 * error: a read failed (retry soon); clear: acted on or finished without a merge (forget the memo);
 * merged: the PR really merged / completed (also forget the memo, and refresh fetch + selection).
 */
export type Verdict = 'hold' | 'error' | 'clear' | 'merged';

/**
 * Evaluate one candidate.
 *
 * @param c - The candidate. / 候補
 * @param blocking - Blocking check names. / ブロッキングチェック名
 * @returns How the evaluation ended. / 評価の終わり方
 */
export async function processCandidate(c: Candidate, blocking: Set<string>): Promise<Verdict> {
  const checks = await readPrChecks(c.cwd, c.prNumber);
  if (checks === null) return 'error'; // transient gh error — retry next tick

  let state = evaluateAutoMergeChecks(checks, blocking);
  // Captured BEFORE the no-CI fallback below can upgrade `unknown` to `pass`:
  // only this value means blocking checks actually ran and passed, which is
  // what the draft-promotion decision needs to distinguish.
  const ciVerified = state === 'pass';
  // A failed merge-state read is not a stable wait: retry on the error clock and re-ask GitHub.
  let mergeStateUnreadable = false;
  // The names a red CI is judged by; another repository's own once its CI is known to have failed.
  let gating = blocking;

  // No blocking CI checks reported (e.g. the branch has no CI configured, or only
  // advisory checks ran). 'unknown' would wait for CI that never arrives and then
  // time out → auto_merge_blocked, so a CLEAN, mergeable PR would never merge.
  // Defer to GitHub's authoritative merge state: only when GitHub itself reports
  // CLEAN (nothing blocking) do we treat it as pass. BLOCKED/BEHIND/DIRTY/UNKNOWN
  // keep waiting, so this never merges past a real pending/failed required check.
  if (state === 'unknown') {
    const ghState = await readMergeState(c.cwd, c.prNumber);
    mergeStateUnreadable = ghState === null;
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
      if (await tryHandleConflict(c, 'merge state DIRTY (no CI checks)')) return 'hold';
      await mark(c.taskId, 'auto_merge_blocked', 'conflict unresolved (DIRTY, no CI)');
      return 'clear';
    } else {
      const project = await judgeProjectChecks(c, checks, ghState);
      if (project.kind === 'unreadable') return 'error';
      if (project.kind === 'failed') {
        state = 'fail';
        gating = project.blocking;
      } else if (c.mode === 'merge') {
        const behind = await isGreenButBehind(c, checks, ghState);
        if (behind === null) return 'error';
        if (behind && (await canContinueAutoMerge(c.taskId))) {
          // Lazy: suites that replace the CI-failure step do not provide this module's imports.
          const { updateBranchIfBehind } = await import('./base-update');
          if (await updateBranchIfBehind(c)) return 'hold';
        }
      }
    }
  }

  // `CodeQL` is not a blocking check, so its red never shows in `state`. Read
  // it before the draft/gate/mode branches: pr mode completes on green.
  if (ciVerified) {
    const codeql = await collectCodeqlRepair(c, checks);
    if (codeql.kind === 'head_changed') return 'clear';
    if (codeql.kind === 'repair') {
      // Re-checked: reading the alerts takes long enough for a stop to land.
      if (await canContinueAutoMerge(c.taskId)) {
        await handleCiFailure(c, [CODEQL_CHECK_NAME], tryHandleConflict, codeql.section);
      }
      return 'hold';
    }
  }

  // Which check held a green PR on THIS pass, for the log and the CI timeout.
  let held: { reason: string; detail: string } | null = null;
  let readFailed = false;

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
        readFailed = draft === null;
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
        return 'hold';
      }
      state = 'pending'; // waits, and still reaches the CI-timeout path below
      held = { reason: gate.reason, detail: gate.detail };
      // NOTE: workflows_pending is retried on the clock too — a required workflow this watcher
      // dispatched itself may not change the PR fingerprint, so a held memo would sit up to 30 min.
      readFailed = gate.reason === 'gate_error' || gate.reason === 'workflows_pending';
      await recordAutoMergeHold(c, held.reason, held.detail);
    }
  }

  if (state === 'pass') {
    forgetHead(c.taskId); // the CI wait is over; a later wait starts from a fresh observation
    const outcome = await handleGreenPr(c, tryHandleConflict);
    // Only a real completion/merge clears the memo; a hold or failure must not look finished.
    // PR mode completes the task without merging, so nothing landed to announce or fetch.
    if (outcome !== 'completed') return outcome;
    return c.mode === 'merge' ? 'merged' : 'clear';
  }

  if (state === 'fail') {
    // Delegated: base update for BEHIND branches, DIRTY-conflict delegation
    // (via the injected conflict handler), no-diff parking, and the
    // bounded CI self-repair bounce all live in auto-merge-ci-failure.
    // A CANCELLED check is infrastructure (superseded push, manual stop,
    // timeout-minutes kill), not a defect: rerun it rather than send an
    // implementer after an unbroken diff (task 1145, 2026-10-07).
    const { failed, cancelled } = splitRedChecks(checks, gating);
    let red = failed;
    if (failed.length === 0) {
      const pending = checks.filter((ch) => gating.has(ch.name) && ch.bucket === 'pending');
      const rest = await handleCancelledChecks(c, cancelled, pending);
      if (!rest) return 'hold'; // re-run dispatched, or waiting on the run / a runner
      red = rest;
    }
    const failedChecks = red.map((ch) => ch.name);
    // A red `CodeQL` adds its alerts but not its name: the env rerun and the
    // base attribution compare names against the blocking checks.
    const codeql = await collectCodeqlRepair(c, checks);
    if (codeql.kind === 'head_changed') return 'clear';
    if (codeql.kind !== 'none' && !(await canContinueAutoMerge(c.taskId))) return 'hold';
    const alerts = codeql.kind === 'repair' ? codeql.section : undefined;
    await handleCiFailure(c, failedChecks, tryHandleConflict, alerts);
    return 'hold';
  }

  // pending / unknown — wait; past the window, confirm the PR is still open first.
  const waitDetail = held
    ? `held: ${held.reason}: ${held.detail}`
    : `CI checks not finished: state=${state}`;
  const outcome = await handlePendingTimeout(c, { mark }, waitDetail);
  if (outcome !== 'waiting') return 'clear';
  // Gate/draft read failures and pending required workflows are waits the fingerprint cannot
  // track, so they retry on their own clock rather than being trusted as a stable wait.
  return readFailed || mergeStateUnreadable ? 'error' : 'hold';
}
