/**
 * backlog-scheduler
 *
 * Single 60-second poller that fires the backlog's periodic AI jobs (innovation
 * session, vulnerability/bug scan) at their configured local hour/weekday. Reads
 * timing from BacklogSchedule (via backlog-schedule-service) so the user can
 * change it at runtime without a restart. Replaces the old hardcoded 12-hour
 * innovation interval.
 *
 * Not responsible for what the jobs do — only for WHEN they run.
 */
import { createLogger } from '../../config/logger';
import { logCycleEvent } from '../observability/cycle-event-logger';
import {
  listSchedules,
  markScheduleRun,
  ensureSchedulesSeeded,
  type BacklogJobKind,
} from './backlog-schedule-service';
import { startGuardIncidentFiler, stopGuardIncidentFiler } from '../workflow/guard-incident-filer';
import { runInnovationSession } from '../memory/innovation-session';
import { runVulnerabilityScan } from '../memory/vulnerability-scan';
import { runLogHealthCheck } from '../system/log-health-check';
import { expireStaleAutoConcerns } from '../memory/concern-source-hygiene';
import { markEventLoopSection } from '../system/event-loop-lag-watchdog';
import { runLoopReview } from '../self-improvement/loop-watcher';
import { runCiWatch } from '../self-improvement/ci-green-keeper';
import { createNotification } from '../communication/notification-service';
import { runDailyReport } from '../reporting/daily-report-service';
import { runMissLedgerJob } from '../self-improvement/miss-ledger-job';
import { runGatePrecisionJob } from '../self-improvement/gate-precision-job';
import { evaluateAndRecordKnowledgeReuse } from '../supervision/knowledge-reuse-evaluator';
import { runPrRiskReviewJob } from '../self-improvement/pr-risk';
import { runOutageSimulationJob } from '../outage-guidance/outage-simulation-job';
import { BACKLOG_JOB_LABELS } from './backlog-job-labels';
import { runRequirementIntakeJob } from './requirement-intake-job';
import { runBounceWeeklyJob } from '../reporting/bounce-weekly/weekly-report-service';
import { runSecurityAlertTaskJobHandler } from '../self-improvement/security-alert-task-job';
import { runDependencyPrFixTaskJobHandler } from '../self-improvement/dependency-pr-fix-task-job';
import { pickDueJob } from './backlog-schedule-due';

// Re-exported so existing importers of the pure due-check keep their path.
export { isJobDue, pickDueJob, type DueJobSelection } from './backlog-schedule-due';

const log = createLogger('scheduling:backlog');

/** How often the poller checks whether a job is due. */
const POLL_INTERVAL_MS = 60_000;

/** Maps each job kind to the function that runs it. */
const HANDLERS: Record<BacklogJobKind, () => Promise<number>> = {
  innovation: runInnovationSession,
  vuln_scan: runVulnerabilityScan,
  health_check: runLogHealthCheck,
  loop_review: runLoopReview,
  ci_watch: runCiWatch,
  daily_report: runDailyReport,
  miss_ledger: runMissLedgerJob,
  gate_precision: runGatePrecisionJob,
  knowledge_reuse: evaluateAndRecordKnowledgeReuse,
  pr_risk_review: runPrRiskReviewJob,
  outage_simulation: runOutageSimulationJob,
  requirement_intake: () => runRequirementIntakeJob(),
  bounce_weekly: () => runBounceWeeklyJob(),
  // NOTE: The wrapper throws when gh fails, so a failure is not recorded as "0 filed".
  security_alert_tasks: () => runSecurityAlertTaskJobHandler(),
  // NOTE: Throws on a gh or gate-file failure, like security_alert_tasks.
  dependency_pr_fix_tasks: () => runDependencyPrFixTaskJobHandler(),
};

// Caps notification body length — raw Error.message can carry stack-trace-like
// noise that would clutter the notification list.
const ERROR_SUMMARY_MAX_LEN = 300;

/** Outcome of a manual (run-now) job execution, used for the completion notification. */
type ManualRunOutcome =
  | { kind: 'success'; count: number }
  | { kind: 'failure'; error: unknown }
  | { kind: 'skipped' };

// In-memory guard so a slow job (LLM calls take tens of seconds) is never
// started twice — neither by overlapping ticks nor by a manual "run now".
const running = new Set<BacklogJobKind>();

let pollHandle: ReturnType<typeof setInterval> | null = null;

/**
 * Summarizes an unknown thrown value into a bounded, single-string message.
 *
 * @param err - Thrown value / スローされた値
 * @returns Message truncated to 300 chars / 300字に切り詰めた要約
 */
function errorSummary(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > ERROR_SUMMARY_MAX_LEN
    ? `${message.slice(0, ERROR_SUMMARY_MAX_LEN)}…`
    : message;
}

/**
 * Records the outcome of a manual (run-now) execution: persists lastRunAt
 * (except when skipped — nothing actually ran) and creates a completion
 * notification. Best-effort — failures here are logged and never affect the
 * job's own result.
 *
 * @param kind - Job that ran / 実行したジョブ
 * @param outcome - Success/failure/skip result / 実行結果
 * @param startedAtMs - When the run started; unused for a skip / 開始時刻
 */
async function recordManualRunOutcome(
  kind: BacklogJobKind,
  outcome: ManualRunOutcome,
  startedAtMs?: number,
): Promise<void> {
  const label = BACKLOG_JOB_LABELS[kind];
  if (outcome.kind !== 'skipped') {
    // Also guards against a duplicate scheduled fire (see isJobDue). ci_watch is
    // timed from its start, so a slow manual run must not push the next one back.
    const ranAt = kind === 'ci_watch' && startedAtMs ? new Date(startedAtMs) : new Date();
    await markScheduleRun(kind, ranAt).catch((err) =>
      log.warn({ err, kind }, 'Failed to record manual run in lastRunAt'),
    );
  }
  let title: string;
  let message: string;
  let metadata: Record<string, unknown>;
  if (outcome.kind === 'success') {
    title = `${label}が完了しました`;
    message = `生成件数: ${outcome.count} 件`;
    metadata = { kind, source: 'run_now', outcome: 'success', count: outcome.count };
  } else if (outcome.kind === 'failure') {
    title = `${label}に失敗しました`;
    message = errorSummary(outcome.error);
    metadata = { kind, source: 'run_now', outcome: 'failure', error: errorSummary(outcome.error) };
  } else {
    title = `${label}はスキップされました`;
    message = '既に実行中のため今回は開始されませんでした';
    metadata = { kind, source: 'run_now', outcome: 'skipped' };
  }
  await createNotification({
    type: 'system',
    title,
    message,
    link: '/backlog/settings',
    metadata,
  }).catch((err) => log.warn({ err, kind }, 'Failed to create run-now completion notification'));
}

/**
 * Runs a backlog job immediately, ignoring its schedule. Used by the "run now"
 * button. No-op (returns 0) if the job is already running.
 *
 * When called as a manual run (default), the completion (success / failure /
 * skip) is recorded as a Notification and lastRunAt is updated; the scheduled
 * path opts out via `opts.source` to avoid daily notification noise.
 *
 * @param kind - Job to run / 実行するジョブ
 * @param since - For health_check only: process entries on or after this time
 * @param opts - source: 'manual' (default, notifies) or 'scheduled' (silent)
 * @returns Number of items produced (ideas/concerns) / 生成件数
 */
export async function runBacklogJobNow(
  kind: BacklogJobKind,
  since?: Date,
  opts: { source?: 'manual' | 'scheduled' } = {},
): Promise<number> {
  const source = opts.source ?? 'manual';
  if (running.has(kind)) {
    log.info({ kind }, 'Job already running — skipping duplicate run');
    if (source === 'manual') {
      await recordManualRunOutcome(kind, { kind: 'skipped' });
    }
    return 0;
  }
  running.add(kind);
  const startedAtMs = Date.now();
  const releaseSection = markEventLoopSection(`backlog-job:${kind}`);
  try {
    const count = kind === 'health_check' ? await runLogHealthCheck(since) : await HANDLERS[kind]();
    // Daily concern hygiene rides on the health check; a failure must not fail it.
    if (kind === 'health_check')
      await expireStaleAutoConcerns().catch((err) => log.warn({ err }, 'Concern expiry failed'));
    // Instrumentation for the daily ~06:00 event-loop stalls (concern #514). A
    // slow run is not a defect (the jobs call LLMs and scan logs), so it goes to
    // the cycle log, not the warning log; a stall itself is event-loop-lag's warn.
    const tookMs = Date.now() - startedAtMs;
    if (tookMs > 3000) {
      logCycleEvent('backlog.slow_job', { cause: kind, durationMs: tookMs });
      log.info({ kind, tookMs }, `Backlog job ran ${Math.round(tookMs / 100) / 10}s`);
    }
    if (source === 'manual') {
      await recordManualRunOutcome(kind, { kind: 'success', count }, startedAtMs);
    }
    return count;
  } catch (err) {
    if (source === 'manual') {
      await recordManualRunOutcome(kind, { kind: 'failure', error: err }, startedAtMs);
    }
    throw err;
  } finally {
    releaseSection();
    running.delete(kind);
  }
}

/** One poll: start at most one job that isJobDue reports as due. */
async function tick(): Promise<void> {
  const now = new Date();
  let schedules;
  try {
    schedules = await listSchedules();
  } catch (err) {
    log.warn({ err }, 'Failed to read backlog schedules');
    return;
  }

  const { start: s, deferred } = pickDueJob(schedules, now, (kind) => running.has(kind));
  if (!s) return;

  // Capture lastRunAt before markScheduleRun overwrites it — used as the
  // `since` cursor for health_check so only new log entries are processed.
  const prevLastRunAt = s.lastRunAt ?? undefined;

  // Claim the slot up front (persisted) so the next tick won't re-fire
  // even if the job runs longer than the poll interval or the server restarts.
  await markScheduleRun(s.kind, now).catch((err) =>
    log.warn({ err, kind: s.kind }, 'Failed to record run start'),
  );
  // `deferred` is logged so a staggered start is visibly a stagger and not a
  // job silently going missing.
  log.info(
    deferred.length > 0 ? { kind: s.kind, hour: s.hour, deferred } : { kind: s.kind, hour: s.hour },
    'Backlog job due — starting',
  );
  void runBacklogJobNow(s.kind, prevLastRunAt, { source: 'scheduled' }).catch((err) =>
    log.warn({ err, kind: s.kind }, 'Scheduled backlog job failed'),
  );
}

/**
 * Start the backlog scheduler. Safe to call multiple times.
 */
export function startBacklogScheduler(): void {
  if (pollHandle) return;
  ensureSchedulesSeeded().catch((err) => log.warn({ err }, 'Failed to seed schedules'));
  pollHandle = setInterval(() => {
    tick().catch((err) => log.warn({ err }, 'Backlog scheduler tick failed'));
  }, POLL_INTERVAL_MS);
  startGuardIncidentFiler();
  log.info('Backlog scheduler started');
}

/**
 * Stop the backlog scheduler.
 */
export function stopBacklogScheduler(): void {
  if (pollHandle) {
    clearInterval(pollHandle);
    pollHandle = null;
    log.info('Backlog scheduler stopped');
  }
  stopGuardIncidentFiler();
}
