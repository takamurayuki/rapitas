/**
 * github-outage/recheck
 *
 * After an outage ends, a held PR goes back to the normal verdict only once its CI has been
 * re-proven: runs that went red or were cancelled during the outage are re-run, runs stuck in the
 * queue are cancelled then re-run, and a head with no run at all is re-kicked (update-branch when
 * behind, else an empty commit on the same tree — operator decision d2=A). Also the same re-kick
 * while only suspected (bounded per PR). Not responsible for the verdict itself (gate.ts).
 */
import { logCycleEvent } from '../../observability';
import {
  MAX_GH_ATTEMPTS,
  MAX_NUDGES_PER_PR,
  NUDGE_GAP_MS,
  OUTAGE_WINDOW_MARGIN_MS,
  QUEUED_STATES,
  RECHECK_MAX_MS,
  type PrProbe,
  type RunInfo,
} from './classify';
import type { GithubOutageDeps } from './sources';
import {
  prKey,
  saveOutageState,
  type OutageState,
  type PrMemory,
  type RecheckRecord,
  type WaitEntry,
} from './state';

const PASSING = ['success', 'skipped', 'neutral'];

export type RecheckStep =
  | { kind: 'done'; why: 'timeout' | 'checked' | 'no_ci' | 'not_runnable' | 'gave_up' }
  | { kind: 'wait' }
  | { kind: 'rerun'; runId: number; attempt: number }
  | { kind: 'cancel'; runId: number }
  | { kind: 'update_branch'; headSha: string }
  | { kind: 'empty_commit'; headSha: string; ref: string };

const emptyRecord = (): RecheckRecord => ({ rerun: {}, cancelled: [], tries: {} });

/** 復旧を確定し、待ち一覧と再試行が必要な通知を保存する。 */
export function beginRecheck(s: OutageState, now: number): void {
  const ep = s.episode;
  if (!ep) return;
  for (const w of Object.values(s.waiting)) {
    if (s.prs[prKey(w.taskId, w.prNumber)]?.excluded) {
      delete s.waiting[String(w.taskId)];
      continue;
    }
    w.phase = 'rechecking';
    w.recoveredAt = now;
    w.recheck ??= emptyRecord();
  }
  for (const m of Object.values(s.prs)) {
    m.nudges = 0;
    m.lastNudgeAt = 0;
    delete m.pendingRerun;
  }
  s.episode = null;
  s.pendingRecoveryNotices.push(ep);
  s.heldLogged = [];
  saveOutageState();
  logCycleEvent('github.outage_recovered', {
    episodeId: ep.id,
    kind: ep.kind,
    startedAt: new Date(ep.startedAt).toISOString(),
    rechecking: Object.keys(s.waiting).map(Number),
  });
}

/**
 * Decide the next re-check step for one PR. Pure.
 *
 * @param probe - Current probe, or null when it failed / 現在の調査結果
 * @param entry - The waiting entry (phase rechecking) / 待ち一覧のエントリ
 * @param now - Epoch ms / 現在時刻
 * @param hasRunHistory - Runs were ever seen for this PR or its base / 起動の実績
 * @returns The step / 次の処理
 */
export function planRecheckStep(
  probe: PrProbe | null,
  entry: WaitEntry,
  now: number,
  hasRunHistory: boolean,
): RecheckStep {
  const recoveredAt = entry.recoveredAt ?? now;
  if (now - recoveredAt > RECHECK_MAX_MS) return { kind: 'done', why: 'timeout' };
  if (!probe) return { kind: 'wait' };
  if (probe.requiredFiles.length === 0) return { kind: 'done', why: 'no_ci' };
  const rec = entry.recheck ?? emptyRecord();
  if (probe.anyRunCount == null) return { kind: 'wait' };
  if (probe.anyRunCount === 0) {
    if (rec.nudgedHead) return { kind: 'wait' }; // the new head's runs are not created yet
    if (probe.skipCi || probe.mergeStateStatus === 'DIRTY' || !hasRunHistory) {
      return { kind: 'done', why: 'not_runnable' };
    }
    return probe.mergeStateStatus === 'BEHIND'
      ? { kind: 'update_branch', headSha: probe.headSha }
      : { kind: 'empty_commit', headSha: probe.headSha, ref: probe.headRef };
  }

  const windowStart = entry.episodeStartedAt - OUTAGE_WINDOW_MARGIN_MS;
  let pending = false;
  for (const file of probe.requiredFiles) {
    // NOTE: Annotated because the full-project tsc reports TS7022 (circular inference) here,
    // although a changed-files-only type-check does not.
    const runs: RunInfo[] | null | undefined = probe.requiredRuns[file];
    if (runs == null) {
      pending = true;
      continue;
    }
    const run: RunInfo | undefined = runs[0];
    if (!run) continue; // never started (paths filter): the pre-merge gate judges that
    const id = String(run.databaseId);
    const attempt = run.attempt ?? 1;
    const done = run.status === 'completed';
    if (rec.cancelled.includes(run.databaseId)) {
      if (done) return { kind: 'rerun', runId: run.databaseId, attempt };
      pending = true;
      continue;
    }
    if (rec.rerun[id] !== undefined) {
      // A re-run keeps its id and createdAt; only the attempt moves.
      if (attempt <= rec.rerun[id] || !done) pending = true;
      continue;
    }
    if (QUEUED_STATES.includes(run.status)) {
      const created = Date.parse(run.createdAt);
      if (run.jobCount === 0 && created <= recoveredAt)
        return { kind: 'cancel', runId: run.databaseId };
      pending = true;
      continue;
    }
    if (!done) {
      pending = true;
      continue;
    }
    if (PASSING.includes(run.conclusion ?? '')) continue;
    // Red before the outage (with margin) is a real failure: leave it to the normal verdict.
    if (Date.parse(run.createdAt) >= windowStart) {
      return { kind: 'rerun', runId: run.databaseId, attempt };
    }
  }
  return pending ? { kind: 'wait' } : { kind: 'done', why: 'checked' };
}

function stepKey(step: RecheckStep): string | null {
  switch (step.kind) {
    case 'rerun':
      return `rerun:${step.runId}`;
    case 'cancel':
      return `cancel:${step.runId}`;
    case 'update_branch':
    case 'empty_commit':
      return `kick:${step.headSha}`;
    default:
      return null;
  }
}

/**
 * Run one re-kick step through gh. The attempt is reserved in the state file BEFORE the call, so
 * a crash in between retries at most MAX_GH_ATTEMPTS times in all.
 *
 * @returns True when gh accepted the step / gh が受け付けたら true
 */
async function runStep(
  step: RecheckStep,
  cwd: string,
  prNumber: number,
  taskId: number,
  rec: RecheckRecord,
  deps: GithubOutageDeps,
): Promise<boolean> {
  const key = stepKey(step);
  if (!key) return false;
  rec.tries[key] = (rec.tries[key] ?? 0) + 1;
  saveOutageState();
  let ok = false;
  if (step.kind === 'rerun') {
    ok = await deps.rerun(cwd, step.runId);
    if (ok) {
      rec.rerun[String(step.runId)] = step.attempt;
      rec.cancelled = rec.cancelled.filter((id) => id !== step.runId);
    }
  } else if (step.kind === 'cancel') {
    ok = await deps.cancel(cwd, step.runId);
    if (ok) rec.cancelled.push(step.runId);
  } else if (step.kind === 'update_branch') {
    ok = await deps.updateBranch(cwd, prNumber);
    if (ok) rec.nudgedHead = step.headSha;
  } else if (step.kind === 'empty_commit') {
    const message = `chore(ci): re-trigger CI after GitHub outage (task #${taskId})`;
    const res = await deps.createEmptyCommit(cwd, step.ref, step.headSha, message);
    // A lost fast-forward means someone else pushed: that push re-triggers CI by itself.
    ok = res.ok || res.moved;
    if (ok) rec.nudgedHead = step.headSha;
    logCycleEvent('github.outage_rechecked', {
      task: taskId,
      prNumber,
      action: 'empty_commit',
      sha: res.ok ? res.sha : null,
    });
  }
  saveOutageState();
  if (step.kind !== 'empty_commit') {
    logCycleEvent('github.outage_rechecked', { task: taskId, prNumber, action: step.kind, ok });
  }
  return ok;
}

/**
 * Advance one waiting PR's post-recovery re-check by one step.
 *
 * @param entry - Waiting entry in phase rechecking / 確かめ直し中のエントリ
 * @param deps - Side effects / 外部の操作
 * @param hasRunHistory - Runs were ever seen for this PR or its base / 起動の実績
 * @returns 'done' when the PR may go back to the normal verdict / 通常の判定に戻せるなら 'done'
 */
export async function advanceRecheck(
  entry: WaitEntry,
  deps: GithubOutageDeps,
  hasRunHistory: boolean,
): Promise<'done' | 'waiting'> {
  entry.recheck ??= emptyRecord();
  const probe = await deps.probePr(entry.cwd, entry.prNumber);
  const step = planRecheckStep(probe, entry, deps.now(), hasRunHistory);
  if (step.kind === 'done') return 'done';
  if (step.kind === 'wait') return 'waiting';
  const key = stepKey(step);
  if (key && (entry.recheck.tries[key] ?? 0) >= MAX_GH_ATTEMPTS) return 'done';
  await runStep(step, entry.cwd, entry.prNumber, entry.taskId, entry.recheck, deps);
  return 'waiting';
}

/**
 * While only suspected: re-kick one symptomatic PR, at most MAX_NUDGES_PER_PR times per episode and
 * NUDGE_GAP_MS apart. Re-runs a run this gate cancelled earlier, else cancels the stuck run, else
 * re-kicks the empty head. Past the cap the PR stops counting toward the suspicion, so the
 * suspicion always ends.
 *
 * @param mem - The PR's memory (mutated) / PR の記録
 * @param probe - Its current probe / 現在の調査結果
 * @param now - Epoch ms / 現在時刻
 * @param deps - Side effects / 外部の操作
 */
export async function nudgeIfDue(
  mem: PrMemory,
  probe: PrProbe,
  now: number,
  deps: GithubOutageDeps,
): Promise<void> {
  if (mem.pendingRerun != null) {
    const run = Object.values(probe.requiredRuns)
      .flatMap((r) => r ?? [])
      .find((r) => r.databaseId === mem.pendingRerun);
    if (run && run.status !== 'completed') return; // the cancel has not landed yet
    if (!run || (await deps.rerun(mem.cwd, run.databaseId))) delete mem.pendingRerun;
    saveOutageState();
    return;
  }
  const sym = mem.symptom;
  if (sym.kind !== 'queued_stuck' && sym.kind !== 'no_runs') return;
  if (now - mem.lastNudgeAt < NUDGE_GAP_MS) return;
  if (mem.nudges >= MAX_NUDGES_PER_PR) {
    mem.excluded = 'nudge_cap';
    mem.symptom = { kind: 'excluded', reason: 'nudge_cap' };
    saveOutageState();
    logCycleEvent('github.outage_nudged', {
      task: mem.taskId,
      prNumber: mem.prNumber,
      action: 'excluded_after_cap',
    });
    return;
  }
  mem.nudges += 1; // reserved before the gh call: a crash never re-kicks past the cap
  mem.lastNudgeAt = now;
  saveOutageState();
  const step: RecheckStep =
    sym.kind === 'queued_stuck'
      ? { kind: 'cancel', runId: sym.runId }
      : probe.mergeStateStatus === 'BEHIND'
        ? { kind: 'update_branch', headSha: probe.headSha }
        : { kind: 'empty_commit', headSha: probe.headSha, ref: probe.headRef };
  const ok = await runStep(step, mem.cwd, mem.prNumber, mem.taskId, emptyRecord(), deps);
  if (ok && step.kind === 'cancel') mem.pendingRerun = step.runId;
  saveOutageState();
  logCycleEvent('github.outage_nudged', {
    task: mem.taskId,
    prNumber: mem.prNumber,
    action: step.kind,
    ok,
  });
}
