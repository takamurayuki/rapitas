/**
 * backlog-schedule-service
 *
 * CRUD + seeding for the backlog's periodic-job timing config (BacklogSchedule).
 * Owns the list of job kinds and their defaults; the scheduler and routes read
 * and write schedules through here. Does NOT run the jobs (see
 * backlog-scheduler.ts) — only stores when they should run.
 */
import { prisma } from '../../config/database';
import { narrowEnumOrNull } from '../../utils/common/type-guards';

/** Periodic backlog jobs that can be scheduled. */
export type BacklogJobKind =
  | 'innovation'
  | 'vuln_scan'
  | 'health_check'
  | 'loop_review'
  | 'ci_watch'
  | 'daily_report'
  | 'miss_ledger'
  | 'gate_precision'
  | 'knowledge_reuse'
  | 'pr_risk_review'
  | 'outage_simulation'
  | 'requirement_intake'
  | 'bounce_weekly'
  | 'security_alert_tasks'
  | 'dependency_pr_fix_tasks';
/** How often a job runs. */
export type BacklogFrequency = 'daily' | 'weekly';

export interface BacklogScheduleConfig {
  kind: BacklogJobKind;
  enabled: boolean;
  frequency: BacklogFrequency;
  /** Local hour the job fires (0-23). */
  hour: number;
  /** Day of week (0=Sun..6=Sat); only meaningful when frequency='weekly'. */
  weekday: number;
  lastRunAt: Date | null;
}

/** All schedulable job kinds, in display order. */
export const BACKLOG_JOB_KINDS: readonly BacklogJobKind[] = [
  'innovation',
  'vuln_scan',
  'health_check',
  'loop_review',
  'ci_watch',
  'daily_report',
  'miss_ledger',
  'gate_precision',
  'knowledge_reuse',
  'pr_risk_review',
  'outage_simulation',
  'requirement_intake',
  'bounce_weekly',
  'security_alert_tasks',
  'dependency_pr_fix_tasks',
];

/**
 * Per-kind defaults used to seed missing rows. Innovation defaults ON to
 * preserve the behaviour the app had before scheduling was configurable; the
 * vulnerability scan is opt-in (filing concerns is more intrusive).
 */
export const DEFAULTS: Record<
  BacklogJobKind,
  { enabled: boolean; frequency: BacklogFrequency; hour: number; weekday: number }
> = {
  innovation: { enabled: true, frequency: 'daily', hour: 3, weekday: 1 },
  vuln_scan: { enabled: false, frequency: 'weekly', hour: 4, weekday: 1 },
  health_check: { enabled: true, frequency: 'daily', hour: 5, weekday: 1 },
  // Weekly Monday morning: compares the two most recent 7-day windows, so a
  // weekly cadence matches the metric granularity exactly.
  loop_review: { enabled: true, frequency: 'weekly', hour: 6, weekday: 1 },
  // Red mainline CI must be noticed within an hour, so isJobDue times ci_watch by
  // elapsed time and ignores the frequency / hour / weekday stored here.
  ci_watch: { enabled: true, frequency: 'daily', hour: 7, weekday: 1 },
  // Every morning at 7:00 (task #564 requirement): summarize the previous 24h
  // of autonomous activity into one notification + /agents/daily-report archive.
  daily_report: { enabled: true, frequency: 'daily', hour: 7, weekday: 1 },
  // Opt-in like vuln_scan: the job spends aux-AI calls and seeds a review
  // queue, so the user enables it deliberately. Daily 6:00 keeps the queue
  // fresh without competing with the 7:00 jobs.
  miss_ledger: { enabled: false, frequency: 'daily', hour: 6, weekday: 1 },
  // Opt-in like miss_ledger: files concerns automatically, so the user
  // enables it deliberately. Weekly (matches loop_review's cadence — the
  // signal is a resolution-pattern rate, not a daily-noticeable event).
  gate_precision: { enabled: false, frequency: 'weekly', hour: 6, weekday: 2 },
  // Default ON unlike gate_precision/miss_ledger: no AI calls, no concerns
  // filed — pure DB arithmetic. Its ABSENCE was actively harmful (the
  // acceptance snapshot's `met` verdict can never be true without at least
  // one recorded comparison — see evaluateAcceptance's unconditional
  // knowledge_reuse_evidence_insufficient reason), so it stays on by default.
  knowledge_reuse: { enabled: true, frequency: 'daily', hour: 5, weekday: 1 },
  // Default ON: no AI calls, no concerns filed. It only settles PR outcome
  // labels and, once per month, records metrics + a threshold review. With
  // PrRiskConfig at its default stage 'off' there are no scores, so it is a
  // near no-op until the user opts in. Weekly + idempotent = monthly (the
  // scheduler has no monthly frequency).
  pr_risk_review: { enabled: true, frequency: 'weekly', hour: 6, weekday: 3 },
  // Default ON like knowledge_reuse: pure computation, no AI calls, no
  // concerns filed, and a no-op without an inventory file. Thursday keeps it
  // off the weekday 1-3 6:00 jobs.
  outage_simulation: { enabled: true, frequency: 'weekly', hour: 6, weekday: 4 },
  // Default ON: filing is idempotent (title / [F-NN] match) and a theme without
  // docs/requirements.md is a no-op. 8:00 stays clear of the 7:00 jobs.
  requirement_intake: { enabled: true, frequency: 'daily', hour: 8, weekday: 1 },
  // Daily, not weekly: a weekly job is due seven days after its last run, so a
  // manual run would move it off Monday. It is a no-op once the week is stored.
  bounce_weekly: { enabled: true, frequency: 'daily', hour: 7, weekday: 1 },
  // Default ON: an open alert that nobody files is exactly what this job
  // exists to prevent. Daily at 9:00, after the alert-backlog-watch workflow
  // has refreshed #1948. Files at most 3 open tasks and only into a theme
  // whose auto-run is enabled, so it cannot flood the shared slot.
  security_alert_tasks: { enabled: true, frequency: 'daily', hour: 9, weekday: 1 },
  // Default ON: a Dependabot PR that failed its required checks is skipped by the
  // auto-merge and then nobody picks it up. 10:00 keeps clear of the 9:00 job above;
  // files at most 2 open tasks, only into a theme whose auto-run is enabled.
  dependency_pr_fix_tasks: { enabled: true, frequency: 'daily', hour: 10, weekday: 1 },
};

/** Coerces an arbitrary value to a valid job kind, or null if unknown. */
export function normalizeJobKind(value: unknown): BacklogJobKind | null {
  return narrowEnumOrNull(value, BACKLOG_JOB_KINDS);
}

function normalizeFrequency(value: unknown): BacklogFrequency {
  return value === 'daily' ? 'daily' : 'weekly';
}

function clampHour(value: unknown): number {
  const n = typeof value === 'number' ? Math.floor(value) : NaN;
  return Number.isFinite(n) ? Math.min(23, Math.max(0, n)) : 3;
}

function clampWeekday(value: unknown): number {
  const n = typeof value === 'number' ? Math.floor(value) : NaN;
  return Number.isFinite(n) ? Math.min(6, Math.max(0, n)) : 1;
}

interface ScheduleRow {
  kind: string;
  enabled: boolean;
  frequency: string;
  hour: number;
  weekday: number;
  lastRunAt: Date | null;
}

function toConfig(row: ScheduleRow): BacklogScheduleConfig {
  return {
    kind: (normalizeJobKind(row.kind) ?? 'innovation') as BacklogJobKind,
    enabled: row.enabled,
    frequency: normalizeFrequency(row.frequency),
    hour: clampHour(row.hour),
    weekday: clampWeekday(row.weekday),
    lastRunAt: row.lastRunAt,
  };
}

/**
 * Creates any missing schedule rows with their defaults. Idempotent.
 *
 * @returns Nothing / なし
 */
export async function ensureSchedulesSeeded(): Promise<void> {
  const existing = await prisma.backlogSchedule.findMany({ select: { kind: true } });
  const have = new Set(existing.map((r) => r.kind));
  const missing = BACKLOG_JOB_KINDS.filter((k) => !have.has(k));
  if (missing.length === 0) return;
  await prisma.backlogSchedule.createMany({
    data: missing.map((kind) => ({ kind, ...DEFAULTS[kind] })),
  });
}

/**
 * Lists all backlog schedules (seeding defaults first).
 *
 * @returns Schedule config for every job kind / 全ジョブ種別の設定
 */
export async function listSchedules(): Promise<BacklogScheduleConfig[]> {
  await ensureSchedulesSeeded();
  const rows = await prisma.backlogSchedule.findMany();
  const byKind = new Map(rows.map((r) => [r.kind, r]));
  // Return in canonical order regardless of insertion order.
  return BACKLOG_JOB_KINDS.map((kind) => toConfig(byKind.get(kind) as ScheduleRow));
}

/**
 * Updates one schedule's fields (only provided fields change).
 *
 * @param kind - Job kind to update / 更新するジョブ種別
 * @param patch - Fields to change / 変更するフィールド
 * @returns Updated config / 更新後の設定
 */
export async function updateSchedule(
  kind: BacklogJobKind,
  patch: { enabled?: boolean; frequency?: unknown; hour?: unknown; weekday?: unknown },
): Promise<BacklogScheduleConfig> {
  await ensureSchedulesSeeded();
  const data: Record<string, unknown> = {};
  if (patch.enabled !== undefined) data.enabled = patch.enabled;
  if (patch.frequency !== undefined) data.frequency = normalizeFrequency(patch.frequency);
  if (patch.hour !== undefined) data.hour = clampHour(patch.hour);
  if (patch.weekday !== undefined) data.weekday = clampWeekday(patch.weekday);
  // `kind` is unique per workspace now, so it cannot address a row by itself.
  // ensureSchedulesSeeded() above guarantees the row exists; the throw states
  // that assumption rather than letting Prisma report a confusing miss.
  const target = await prisma.backlogSchedule.findFirst({
    where: { kind },
    select: { id: true },
  });
  if (!target) throw new Error(`[backlog-schedule] no schedule row for kind ${kind}`);
  const row = await prisma.backlogSchedule.update({ where: { id: target.id }, data });
  return toConfig(row as ScheduleRow);
}

/**
 * Records that a job ran (persists the once-per-day guard across restarts).
 *
 * @param kind - Job kind that ran / 実行したジョブ種別
 * @param at - Run timestamp / 実行時刻
 */
export async function markScheduleRun(kind: BacklogJobKind, at: Date): Promise<void> {
  // updateMany, because `kind` alone is no longer a unique key and nothing
  // here needs the updated row back.
  await prisma.backlogSchedule.updateMany({ where: { kind }, data: { lastRunAt: at } });
}
