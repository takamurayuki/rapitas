/**
 * daily-report-service
 *
 * Persistence layer + job runner of the autonomous-activity daily report
 * (task #564): fetches the last-24h raw rows (read-only DB + cycle NDJSON),
 * runs the pure aggregation core, applies the fail-open AI polish, and writes
 * ONE notification (type='daily_report') that doubles as the /agents/daily-report
 * archive entry. Aggregation lives in daily-report-core, rendering in
 * daily-report-format; this module re-exports both as the public entry point.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { createNotification } from '../communication/notification-service';
import { buildNotificationI18n } from '../communication/notification-i18n';
import { DAILY_REPORT_WINDOW_MS, buildDailyReportData, localDateStamp } from './daily-report-core';
import { collectDailyReportData, collectPlanGrowth } from './daily-report-collect';
import { appendPlanGrowthSection } from './plan-growth-section';
import { runBriefingHook } from './briefing/briefing-hook';
import { notifyTierComparisonIfDue } from '../workflow/verifier-tier-relief/relief-notify';
import { appendSelfVerifyMissSection, loadSelfVerifyMissSummary } from './self-verify-miss-section';
import { appendTaskSplitSection, loadTaskSplitSummary } from './task-split-section';
import {
  appendKnowledgeQualitySection,
  loadKnowledgeQualitySummary,
} from './knowledge-quality-section';
import { loadViewpointReportSection } from '../self-improvement/review-viewpoints';
import {
  appendSelfReviewPanelSection,
  loadSelfReviewPanelSummary,
} from './self-review-panel-section';
import { appendWatchMetricsSection, loadWatchMetrics } from './watch-metrics';
import {
  appendBounceCodeChangeSection,
  loadBounceCodeChangeSummary,
} from '../workflow/code-change-record/bounce-code-change-section';
import { appendUsageSection, loadUsageSummary } from './usage-by-role';
import {
  appendAnswerDelegationSection,
  loadAnswerDelegationSummary,
} from './answer-delegation-section';
import { appendAskRapiSection, loadAskRapiSummary } from './ask-rapi-section';
import {
  aiFormatDailyReport,
  dailyReportCounts,
  formatDailyReport,
  formatDailyReportSummary,
} from './daily-report-format';

// Public API surface: consumers (scheduler, routes, tests) import everything
// from this module — the core/format files are internal structure.
export * from './daily-report-core';
export * from './daily-report-format';
// NOTE: Collection moved to daily-report-collect (task 1616); re-exported so
// existing importers (test-support) keep this module as their entry point.
export { countCycleLogRestarts, collectDailyReportData } from './daily-report-collect';

const log = createLogger('reporting:daily-report');

/**
 * Title of the daily-report notification — also the idempotency key.
 *
 * @param date - Local YYYY-MM-DD report day / レポート対象日
 * @returns Notification title / 通知タイトル
 */
export function dailyReportTitle(date: string): string {
  return `デイリーレポート ${date}`;
}

/**
 * Run one daily report: idempotency check → collect → aggregate → AI format
 * (fail-open to plain tables) → notification. The notification IS the archive
 * row read by /agents/daily-report (plan decision: single write, always consistent).
 *
 * @returns 1 when a report was created, 0 when today's already exists / 作成件数
 */
export async function runDailyReport(): Promise<number> {
  const now = new Date();
  const date = localDateStamp(now);
  const title = dailyReportTitle(date);

  // Second defence beside the scheduler's once-per-day guard: a manual
  // run-now after the scheduled run must not produce a duplicate archive row.
  const existing = await prisma.notification.findFirst({
    where: { type: 'daily_report', title },
    select: { id: true },
  });
  if (existing) {
    log.info({ date }, '[daily-report] Report already exists for today — skipping');
    return 0;
  }

  const windowStart = new Date(now.getTime() - DAILY_REPORT_WINDOW_MS);
  // Task 1602: self-verify misses count as activity and get their own section.
  const missSummary = await loadSelfVerifyMissSummary(windowStart, now);
  const raw = await collectDailyReportData(windowStart, now);
  raw.selfVerifyMissCount = missSummary?.misses ?? 0;
  // After collect, so the plan-critic lookup stays the first transition query.
  const splitSummary = await loadTaskSplitSummary(windowStart, now);
  const panelSummary = await loadSelfReviewPanelSummary(windowStart, now);
  const planGrowth = await collectPlanGrowth(windowStart, now);
  // Task 1653: each metric fails on its own; never throws.
  const knowledgeQuality = await loadKnowledgeQualitySummary(windowStart, now);
  const bounceCodeChange = await loadBounceCodeChangeSummary(windowStart, now); // never throws
  const watchMetrics = await loadWatchMetrics(now); // task 1651; never throws
  const usageByRole = await loadUsageSummary(now); // task 1705; never throws
  const answerDelegation = await loadAnswerDelegationSummary(now); // task 1745; never throws
  const askRapi = await loadAskRapiSummary(windowStart, now); // task 1605; never throws
  const data = buildDailyReportData(raw, now);

  let reportMarkdown = formatDailyReport(data);
  let aiFormatted = false;
  // Empty day: skip the AI call entirely (weekly-review's short-circuit
  // pattern) — the plain report already states the zeros / satiation reason.
  if (!data.empty) {
    try {
      reportMarkdown = await aiFormatDailyReport(data);
      aiFormatted = true;
    } catch (err) {
      // Fail-open (K-5197): the report must ship even when the aux AI cannot
      // run — the plain aggregate tables are the guaranteed fallback.
      log.warn({ err, date }, '[daily-report] AI formatting failed — using plain aggregate');
    }
  }

  // After the AI polish, so the counts and rates are never rewritten.
  reportMarkdown = appendSelfVerifyMissSection(reportMarkdown, missSummary);
  // Task 1586: viewpoint counts and recurrences; never throws.
  reportMarkdown = `${reportMarkdown}\n\n${await loadViewpointReportSection(now)}`;
  reportMarkdown = appendTaskSplitSection(reportMarkdown, splitSummary);
  reportMarkdown = appendSelfReviewPanelSection(reportMarkdown, panelSummary);
  reportMarkdown = appendPlanGrowthSection(reportMarkdown, planGrowth);
  reportMarkdown = appendKnowledgeQualitySection(reportMarkdown, knowledgeQuality);
  reportMarkdown = appendWatchMetricsSection(reportMarkdown, watchMetrics);
  reportMarkdown = appendBounceCodeChangeSection(reportMarkdown, bounceCodeChange);
  reportMarkdown = appendUsageSection(reportMarkdown, usageByRole);
  reportMarkdown = appendAnswerDelegationSection(reportMarkdown, answerDelegation);
  reportMarkdown = appendAskRapiSection(reportMarkdown, askRapi);
  const summaryMessage = formatDailyReportSummary(data);
  await createNotification({
    type: 'daily_report',
    title,
    message: summaryMessage,
    link: '/agents/daily-report',
    i18n: buildNotificationI18n('daily_report', { date, message: summaryMessage }),
    metadata: {
      date,
      windowStart: data.windowStart,
      windowEnd: data.windowEnd,
      aiFormatted,
      satiated: data.satiated,
      satiatedReason: data.satiatedReason,
      counts: dailyReportCounts(data),
      sections: {
        completedTasks: data.completedTasks,
        mergedPrs: data.mergedPrs,
        concernsBySource: data.concerns.bySource,
        learnings: data.learnings,
        decisions: data.decisions,
        upcomingQueue: data.upcomingQueue,
        restartBreakdown: data.restartBreakdown,
        humanIntervention: data.humanIntervention,
        planCritic: data.planCritic,
        selfVerifyMisses: missSummary,
        taskSplit: splitSummary,
        selfReviewPanel: panelSummary,
        planGrowth,
        knowledgeQuality,
        watchMetrics,
        bounceCodeChange,
        usageByRole,
        answerDelegation,
        askRapi,
      },
      reportMarkdown,
    },
  });

  log.info(
    { date, aiFormatted, satiated: data.satiated, completed: data.completedTasks.length },
    '[daily-report] Daily report created',
  );
  // The one-time per-tier comparison rides the morning run; it never throws,
  // so a failure cannot take the report down (task 1589).
  await notifyTierComparisonIfDue(data.tierLedger);
  // Fail-open audio briefing: runBriefingHook never throws and adds no
  // notification unless audio was actually produced.
  await runBriefingHook(
    raw.tasks.map((t) => ({ id: t.id, title: t.title, prNumber: t.prNumber })),
    date,
  );
  return 1;
}
