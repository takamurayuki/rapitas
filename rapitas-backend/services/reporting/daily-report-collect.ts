/**
 * daily-report-collect
 *
 * Read-only collection of the daily report's raw rows (DB + cycle NDJSON) for
 * one window. Not responsible for rendering or writing the report. Aggregation
 * belongs to daily-report-core, except plan growth, which is summarized here
 * (task 1623) so the core's raw shape stays unchanged.
 */
// NOTE: Moved out of daily-report-service (task 1616) so the service stays
// under the 300-line limit; the service re-exports the public functions.
import { readFile } from 'fs/promises';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { getCycleLogFilePath } from '../observability/cycle-event-logger';
import { localDateStamp, type DailyReportRaw } from './daily-report-core';
import { PLAN_CRITIC_CAUSES, type RawCriticTransition } from './daily-report-critic';
import { loadTierLedger } from '../workflow/verifier-tier-relief/relief-ledger';
import type { PlanGrowthSummary } from './plan-growth-section';

const log = createLogger('reporting:daily-report');

/**
 * Count `restart.triggered` cycle events inside the window. The 24h window can
 * span two daily NDJSON files (today + yesterday). Best-effort: a missing or
 * unreadable file contributes 0 — filesystem trouble must not kill the report.
 *
 * @param windowStart - Window start / 窓の開始
 * @param now - Window end / 窓の終了
 * @returns Restart count from the cycle log / cycle log 由来の再起動回数
 */
export async function countCycleLogRestarts(windowStart: Date, now: Date): Promise<number> {
  const stamps = [...new Set([localDateStamp(windowStart), localDateStamp(now)])];
  let count = 0;
  for (const stamp of stamps) {
    let text: string;
    try {
      text = await readFile(getCycleLogFilePath(stamp), 'utf8');
    } catch {
      continue; // Missing day file — the dev-restart path may simply not have run.
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as { evt?: string; t?: string };
        if (rec.evt !== 'restart.triggered' || !rec.t) continue;
        const at = new Date(rec.t);
        if (at >= windowStart && at <= now) count++;
      } catch {
        // Skip malformed lines.
      }
    }
  }
  return count;
}

/**
 * Event types written by plan-growth. Kept as literals so the report does not
 * pull in the workflow module graph; a test pins the match.
 */
export const PLAN_GROWTH_REPORT_EVENTS = {
  version: 'plan_version_metrics',
  baseline: 'plan_growth_baseline',
  settled: 'plan_growth_carve_settled',
};

/** The payload fields read from the three record types. */
interface GrowthPayload {
  sha256?: unknown;
  declaredFileCount?: unknown;
  followUpTaskIds?: unknown;
}

interface GrowthRow {
  id: number;
  eventType: string;
  correlationId: string | null;
  payload: string | null;
}

function parseGrowthPayload(payload: string | null): GrowthPayload {
  try {
    const v = JSON.parse(payload ?? '') as unknown;
    return v && typeof v === 'object' ? (v as GrowthPayload) : {};
  } catch {
    return {};
  }
}

/** Sum the per-task growth; `rows` must be ordered by id ascending. */
function summarizePlanGrowth(rows: GrowthRow[]): PlanGrowthSummary {
  const byTask = new Map<string | null, GrowthRow[]>();
  for (const row of rows) {
    const list = byTask.get(row.correlationId);
    if (list) list.push(row);
    else byTask.set(row.correlationId, [row]);
  }
  const followUps = new Set<number>();
  let revisionCount = 0;
  let addedFileCount = 0;
  let noBaselineTaskCount = 0;
  for (const events of byTask.values()) {
    // Each settled row lists every follow-up so far, so union instead of adding.
    for (const e of events) {
      if (e.eventType !== PLAN_GROWTH_REPORT_EVENTS.settled) continue;
      const ids = parseGrowthPayload(e.payload).followUpTaskIds;
      if (Array.isArray(ids)) {
        for (const id of ids) if (typeof id === 'number') followUps.add(id);
      }
    }
    // The oldest baseline row wins, as in readGrowthState.
    const row = events.find((e) => e.eventType === PLAN_GROWTH_REPORT_EVENTS.baseline);
    const base = row ? parseGrowthPayload(row.payload) : null;
    if (!row || typeof base?.sha256 !== 'string' || typeof base.declaredFileCount !== 'number') {
      noBaselineTaskCount++;
      continue;
    }
    const shas = new Set<string>();
    let largest = base.declaredFileCount;
    for (const e of events) {
      if (e.eventType !== PLAN_GROWTH_REPORT_EVENTS.version || e.id <= row.id) continue;
      const v = parseGrowthPayload(e.payload);
      if (typeof v.sha256 === 'string' && v.sha256 !== base.sha256) shas.add(v.sha256);
      if (typeof v.declaredFileCount === 'number') {
        largest = Math.max(largest, v.declaredFileCount);
      }
    }
    revisionCount += shas.size;
    addedFileCount += largest - base.declaredFileCount;
  }
  return {
    carvedTaskCount: followUps.size,
    followUpTaskIds: [...followUps].sort((a, b) => a - b),
    revisionCount,
    addedFileCount,
    activeTaskCount: byTask.size,
    noBaselineTaskCount,
  };
}

/**
 * Summarize the plan growth of every task with a growth record in the window,
 * cumulative since its baseline.
 *
 * @param windowStart - Window start / 窓の開始
 * @param now - Window end / 窓の終了
 * @returns Summary, or null (never a throw) when a read fails / 集計（取得失敗は null）
 */
export async function collectPlanGrowth(
  windowStart: Date,
  now: Date,
): Promise<PlanGrowthSummary | null> {
  try {
    const eventType = { in: Object.values(PLAN_GROWTH_REPORT_EVENTS) };
    // NOTE: prisma directly, not queryEvents — that one caps at 50 rows and
    // throws on a single broken payload.
    const active = await prisma.timelineEvent.findMany({
      where: { eventType, createdAt: { gte: windowStart, lte: now } },
      select: { correlationId: true },
    });
    const ids = [...new Set(active.flatMap((r) => r.correlationId ?? []))];
    if (ids.length === 0) return summarizePlanGrowth([]);
    const rows = await prisma.timelineEvent.findMany({
      where: { eventType, correlationId: { in: ids }, createdAt: { lte: now } },
      select: { id: true, eventType: true, correlationId: true, payload: true },
      orderBy: { id: 'asc' },
    });
    return summarizePlanGrowth(rows);
  } catch (err) {
    log.warn({ err }, '[daily-report] Plan growth lookup failed');
    return null;
  }
}

/** Best-effort: a failed lookup yields null so the report still ships. */
async function collectCriticTransitions(
  windowStart: Date,
  now: Date,
): Promise<RawCriticTransition[] | null> {
  try {
    return await prisma.workflowTransition.findMany({
      where: { cause: { in: PLAN_CRITIC_CAUSES }, createdAt: { gte: windowStart, lte: now } },
      select: { cause: true, metadata: true },
    });
  } catch (err) {
    log.warn({ err }, '[daily-report] Plan critic lookup failed');
    return null;
  }
}

/**
 * Fetch every raw ingredient for the report window. Read-only against the DB.
 *
 * @param windowStart - Window start / 窓の開始
 * @param now - Window end / 窓の終了
 * @returns Raw rows for buildDailyReportData / 集計コアへの入力
 */
export async function collectDailyReportData(
  windowStart: Date,
  now: Date,
): Promise<DailyReportRaw> {
  const completed = await prisma.task.findMany({
    where: { status: { in: ['done', 'completed'] }, completedAt: { gte: windowStart, lte: now } },
    select: { id: true, title: true, completedAt: true },
    orderBy: { completedAt: 'asc' },
  });

  // Resolve linked PR numbers for the completed tasks in one query.
  const prByTask = new Map<number, number>();
  if (completed.length > 0) {
    const linked = await prisma.gitHubPullRequest.findMany({
      where: { linkedTaskId: { in: completed.map((t) => t.id) } },
      select: { prNumber: true, linkedTaskId: true },
    });
    for (const pr of linked) {
      if (pr.linkedTaskId != null && !prByTask.has(pr.linkedTaskId)) {
        prByTask.set(pr.linkedTaskId, pr.prNumber);
      }
    }
  }

  const [prs, concerns, decisions, themes, queueCandidates, restartNotifications] =
    await Promise.all([
      // NOTE: mergedAt column does not exist — the updatedAt window is a
      // documented approximation (metadata carries approximate:true). The
      // state is stored lowercase 'merged' by sync-webhook.
      prisma.gitHubPullRequest.findMany({
        where: { state: 'merged', updatedAt: { gte: windowStart, lte: now } },
        select: { prNumber: true, title: true, url: true },
        orderBy: { updatedAt: 'asc' },
      }),
      prisma.knowledgeEntry.findMany({
        where: { sourceType: 'concern', createdAt: { gte: windowStart, lte: now } },
        select: { id: true, title: true, tags: true },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.decisionLog.findMany({
        where: { createdAt: { gte: windowStart, lte: now } },
        select: {
          id: true,
          decision: true,
          rationale: true,
          context: true,
          predictedOutcome: true,
          confidence: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.themeAutoRun.findMany({ select: { themeId: true, enabled: true, status: true } }),
      // Top-level pending tasks; 'blocked' rows are excluded by status. The
      // exact selection order is theme-scoped — this is a cross-theme preview.
      prisma.task.findMany({
        where: { status: 'todo', parentId: null },
        select: { id: true, title: true, priority: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: 100,
      }),
      // Second restart path: auto-restart-merged-code records a Notification
      // (title='自動再起動') and never writes a cycle event — disjoint sources.
      prisma.notification.count({
        where: { title: '自動再起動', createdAt: { gte: windowStart, lte: now } },
      }),
    ]);

  const fromCycleLog = await countCycleLogRestarts(windowStart, now);
  // Never throws: an unreadable ledger only drops its section (task 1589).
  const tierLedger = await loadTierLedger(now);

  return {
    tasks: completed.map((t) => ({
      id: t.id,
      title: t.title,
      completedAt: t.completedAt,
      prNumber: prByTask.get(t.id) ?? null,
    })),
    prs,
    concerns,
    decisions,
    restarts: { fromCycleLog, fromNotifications: restartNotifications },
    themes,
    queueCandidates,
    tierLedger,
    criticTransitions: await collectCriticTransitions(windowStart, now),
  };
}
