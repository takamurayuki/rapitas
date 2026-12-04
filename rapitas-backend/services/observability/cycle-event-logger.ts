/**
 * Cycle Event Logger
 *
 * Structured, machine-readable event stream for the auto-run perpetual cycle
 * (the "永久機関"). Every lifecycle event — theme idle/resume, backlog 起票,
 * task enqueue, phase transition, completion/block, PR/merge, restart — is
 * appended as a single NDJSON line to a dedicated daily file so an AI monitor
 * can reconstruct the whole timeline by reading one file (no DB queries, no
 * console scraping).
 *
 * This sink is AGENT-FACING: the format is optimised for cheap parsing, not for
 * human reading. The human-facing trail (UI 実行ログ) is the ActivityLog /
 * Notification tables; this logger never replaces those. It is purely additive
 * and, like the central logger, never throws — observability must not crash the
 * cycle it observes.
 */
import { createWriteStream, mkdirSync, type WriteStream } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

/** Stable event taxonomy for the perpetual cycle. Extend as new events appear. */
export type CycleEventName =
  // theme-level auto-run state
  | 'theme.started'
  | 'theme.idle'
  | 'theme.resumed'
  | 'theme.stopped'
  // idle-stop timer (task 784): the theme ran dry and no new task was filed
  // for idleStopMinutes, so auto-run was disabled (enabled=false)
  | 'auto_run.idle_stopped'
  // backlog refill (起票)
  | 'backlog.promoted'
  | 'backlog.concern_stale_resolved'
  | 'backlog.refill'
  // self-refill while the theme is idle-stopped (task 784): learning loop
  // maintained per design point 6, but does NOT re-arm auto-run
  | 'backlog.refill_while_stopped'
  // task scheduling
  | 'task.selected'
  | 'task.enqueued'
  | 'ci_repair.waiting_for_boundary'
  | 'ci_repair.stale_yield_discarded'
  | 'theme.ci_repair_waiting_global_slot'
  | 'theme.ci_repair_admitted'
  | 'task.preempted_for_ci_repair'
  | 'task.resumed_after_ci_repair'
  // scope-overlap deferral (task 573): a candidate was passed over because its
  // plan files overlap an open auto-PR's changed files
  | 'task.deferred'
  // merge barrier (task 573): selection held while the theme's own PR is open
  | 'task.barrier_hold'
  // resource-contention gate (task 725): selection held one cycle because the
  // host CPU is busy AND the run is intentionally parallelized
  | 'task.resource_hold'
  // calendar-slot gate (task 1174): selection held around a Google Calendar
  // busy block / released at its end
  | 'task.calendar_hold'
  | 'task.calendar_hold_released'
  // calendar phase-boundary hold (task 1174): a running task stopped at its
  // next phase checkpoint around a busy block / resumed after it
  | 'task.calendar_phase_hold'
  | 'task.calendar_phase_released'
  // implementer overlap hold (2026-08-30): the implementer is held because the
  // files its research/plan names are still changing in an open auto-PR
  | 'task.implement_overlap_hold'
  | 'task.implement_overlap_released'
  // periodic re-check signal while the implementer overlap hold continues
  // (task 954): fires every HOLD_SIGNAL_INTERVAL_MS to prove the retry loop
  // is still invoking guardImplementOverlap() during a long hold
  | 'task.implement_overlap_holding'
  // dequeue()/tryDequeueCandidate() silently skipped an overlap-held candidate
  // (task 954): the scheduler-side re-check that guardImplementOverlap()
  // depends on being invoked every poll can itself drop the candidate
  // without a trace. `reason` distinguishes which silent-skip branch fired.
  | 'task.dequeue_skipped'
  // workflow phase progression
  | 'phase.transition'
  // task terminal / hold states
  | 'task.completed'
  | 'task.blocked'
  | 'task.skipped'
  | 'task.awaiting_approval'
  | 'task.awaiting_answer'
  | 'task.hang_backstop'
  // the task became runnable again between the failure decision and the write
  | 'task.revived'
  // queue-stall self-healing (task 618): residue release + starvation detection
  | 'task.stall_released'
  | 'queue.starvation_detected'
  // zero-progress spin (task 653): a theme reports running but its current task
  // has produced no AgentExecution for the whole threshold window
  | 'theme.zero_progress_detected'
  | 'theme.waiting_for_slot'
  // task 1691: selected nothing because every candidate is parked — why no stall was reported
  | 'theme.waiting_for_parked_candidates'
  | 'theme.waiting_for_overlap_hold'
  | 'theme.waiting_for_merge'
  // task 1174: current task waits at a calendar phase checkpoint
  | 'theme.waiting_for_calendar_slot'
  // task 1592: current task is held at the pre-implementer parallel re-check
  | 'theme.waiting_for_parallel_recheck'
  // A theme reporting running while it has selected NOTHING and has nothing
  // dispatchable — the state that produced a four-hour silent outage on
  // 2026-09-27, watched by auto-run-no-selection-watch.
  | 'theme.no_selection_progress'
  // The same "selected nothing" state, correctly attributed: every remaining
  // task is held or awaiting an answer, so a person has to clear it and the
  // scheduler is behaving. Split out 2026-10-13 after measuring 40
  // no_selection_progress events in one day, all of them this state.
  | 'theme.parked_awaiting_human'
  | 'theme.approval_pause_released'
  // Backlog promotion refused because the per-theme outstanding-created cap is
  // full. Added 2026-10-13: the refusal used to return 0 in silence, so a theme
  // that had stopped filing gave an operator nothing to go on.
  | 'backlog.cap_reached'
  // Requirement intake filed nothing for a reason that is not "everything is
  // already filed". Added 2026-10-14: the job returned a bare count, so a theme
  // that can never file again looked identical to one with nothing to do —
  // measured on TempoRaid, idle with its preview config never registered.
  | 'intake.stalled'
  // git / PR outcomes
  | 'commit.created'
  | 'pr.created'
  | 'pr.merged'
  | 'pr.merge_failed'
  // self-deploy; restart.waiting = merged code held back by a boundary or gate
  | 'restart.triggered'
  | 'restart.waiting'
  // restart wait: auto-run stops starting new work so merged code can activate
  | 'restart.wait_started'
  | 'restart.wait_ended'
  // a backlog job that ran longer than 3s (concern #514 instrumentation)
  | 'backlog.slow_job'
  // self-CPU heartbeat (services/system/cpu-usage-monitor.ts), opt-in
  // diagnostic for sustained-high-CPU investigations
  | 'system.cpu_sample'
  // heavy-check slot safety exceptions (task 1553): the verification gate ran a
  // heavy command without the slot (wait limit) or freed it before the timed-out
  // child closed (kill grace) — the only two cases that may overlap heavy checks
  | 'verify.heavy_slot_fail_open'
  | 'verify.heavy_slot_kill_grace_release'
  // GitHub outage gate (task 1731): CI-based bounces, budgets and give-ups wait out an outage
  | 'github.outage_started'
  | 'github.outage_task_held'
  | 'github.outage_nudged'
  | 'github.outage_recovered'
  | 'github.outage_rechecked'
  | 'github.outage_long';

/**
 * Optional structured fields attached to a cycle event. Keep keys short and
 * stable — they become column-like fields an AI greps on. `cause` carries a
 * machine-readable reason code on failures; `msg` is a short human gloss.
 */
export interface CycleEventFields {
  /** Theme (auto-run unit) id / テーマID */
  theme?: number;
  /** Task id / タスクID */
  task?: number;
  /** Workflow phase or role / フェーズ・ロール */
  phase?: string;
  role?: string;
  /** Status transition endpoints / 遷移前後ステータス */
  from?: string;
  to?: string;
  /** Whether the event represents a successful outcome / 成否 */
  ok?: boolean;
  /** Machine-readable reason/cause code on holds & failures / 機械可読な要因コード */
  cause?: string;
  /** Short human-readable gloss for quick scanning / 走り読み用の短い説明 */
  msg?: string;
  /** Any extra domain fields (prNumber, count, durationMs, ...) */
  [key: string]: unknown;
}

/** Directory holding the daily cycle log files (shares RAPITAS_DATA_DIR with the central logger). */
function getLogsDir(): string {
  const override = process.env.RAPITAS_DATA_DIR;
  const base = override && override.trim().length > 0 ? override : join(homedir(), '.rapitas');
  return join(base, 'logs');
}

/** Local YYYY-MM-DD stamp for a date (defaults to now). */
function dateStamp(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
}

/**
 * Absolute path of the cycle event NDJSON file for a given day.
 *
 * @param stamp - YYYY-MM-DD day (defaults to today) / 対象日
 * @returns NDJSON file path / NDJSONファイルパス
 */
export function getCycleLogFilePath(stamp: string = dateStamp()): string {
  return join(getLogsDir(), `cycle-${stamp}.ndjson`);
}

// Append-only daily handle, rotated when the local date changes so an always-on
// process keeps writing to "today's" file across midnight.
let currentStamp = '';
let stream: WriteStream | null = null;

function ensureStream(): WriteStream | null {
  const stamp = dateStamp();
  // stream.destroyed guards against a real incident observed 2026-09-18: an
  // async write failure after the date rollover (disk hiccup, AV lock, ENOENT)
  // emits 'error', which Node auto-destroys the stream for — but the handler
  // below only swallowed the error, never re-derived the stream. Every event
  // for the rest of the day silently vanished into a dead stream reference
  // (the `stamp === currentStamp && stream` reuse check alone can't tell a
  // destroyed stream from a live one). Falling through to recreate it here is
  // the same recovery path a genuine date change already takes.
  if (stamp === currentStamp && stream && !stream.destroyed) return stream;
  try {
    mkdirSync(getLogsDir(), { recursive: true });
    stream?.end();
    stream = createWriteStream(getCycleLogFilePath(stamp), { flags: 'a' });
    // A WriteStream is an EventEmitter: an async write failure (disk full, file
    // removed) emits 'error', which crashes the process if unhandled. Swallow it
    // — observability must never take down the cycle it observes. Node
    // auto-destroys the stream on 'error', so the destroyed-check above is what
    // actually recovers; this handler only prevents the crash.
    stream.on('error', () => {});
    currentStamp = stamp;
  } catch {
    // If the file can't be opened, drop file logging rather than crash.
    stream = null;
  }
  return stream;
}

/**
 * Append one cycle event as an NDJSON line. Never throws; failures are dropped.
 *
 * The emitted object is `{ t, evt, ...fields }` with `t` (ISO timestamp) and
 * `evt` (event name) always first so every line is self-describing.
 *
 * @param evt - Event name from the stable taxonomy / イベント名
 * @param fields - Structured fields (theme/task/cause/...) / 付随フィールド
 */
export function logCycleEvent(evt: CycleEventName, fields: CycleEventFields = {}): void {
  // Skip file output under tests so transient test events never pollute the
  // shared daily file (mirrors the central logger's isTest guard). Read at call
  // time so a test can opt into the write path with a scratch RAPITAS_DATA_DIR.
  if (process.env.NODE_ENV === 'test') return;
  try {
    const record: Record<string, unknown> = { t: new Date().toISOString(), evt, ...fields };
    ensureStream()?.write(`${JSON.stringify(record)}\n`);
  } catch {
    // Never let an observability failure propagate into the cycle.
  }
}

/**
 * Test-only: close and forget the cached stream so the next `logCycleEvent`
 * call re-derives it from the current `RAPITAS_DATA_DIR`/date. Without this,
 * tests that swap `RAPITAS_DATA_DIR` between cases (each via a fresh tmpdir)
 * still share the module-level `stream` cached by an earlier case in the same
 * file, silently writing into a directory a later `afterEach` already deleted.
 */
export function _resetForTests(): void {
  stream?.end();
  stream = null;
  currentStamp = '';
}
