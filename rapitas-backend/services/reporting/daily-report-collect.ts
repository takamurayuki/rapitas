/**
 * daily-report-collect
 *
 * Read-only collection of the daily report's raw rows (DB + cycle NDJSON) for
 * one window. Not responsible for aggregation, rendering or writing the report.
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
