/**
 * StatusAnswerMetrics
 *
 * The bounce and CI halves of a status answer: bounces per phase with its
 * definition, the latest bounce reasons, CI waits and CI results. Reads
 * through StatusSource only.
 */
import { createLogger } from '../../../config/logger';
import {
  formatCodeChangeLine,
  type CodeChangeBreakdown,
} from '../../workflow/code-change-record/bounce-attribution';
import {
  BOUNCE_NUMERATOR_CAUSES,
  PHASE_COMPLETED_PREFIX,
  bounceRateSince,
  computeBounceRate,
} from './bounce-rate';
import {
  DAY_MS,
  DIRECTION_TEXT,
  awaitingCi,
  ciLine,
  ciQuery,
  incompleteNotes,
  reasonOf,
  section,
  type StatusSection,
} from './status-sections';
import type { StatusSource, StatusTransition } from './status-source';

const log = createLogger('assistant:status-metrics');

const BREAKDOWN_NOTE =
  '内訳は、差し戻しの時刻以前に始まった同じタスクの最新の実装担当の実行で分けています。';

/** Runs for the breakdown; null (never a throw) so the totals still answer. */
async function implementerRuns(source: StatusSource, rows: StatusTransition[], since: Date) {
  const taskIds = rows.flatMap((r) =>
    r.taskId !== null && r.cause && BOUNCE_NUMERATOR_CAUSES.includes(r.cause) ? [r.taskId] : [],
  );
  try {
    return await source.listImplementerRuns({ taskIds: [...new Set(taskIds)], since });
  } catch (err) {
    log.warn({ err }, '[status] Implementer run lookup failed');
    return null;
  }
}

const breakdownLine = (label: string, b: CodeChangeBreakdown | null) =>
  b ? `${label}の内訳: ${formatCodeChangeLine(b)}` : `${label}の内訳: 取得できませんでした`;

export async function bounces(source: StatusSource): Promise<StatusSection[]> {
  const now = source.now();
  const rate = await section('bounceRate', async () => {
    const rows = await source.listTransitions({
      since: bounceRateSince(now),
      causes: BOUNCE_NUMERATOR_CAUSES,
      causePrefixes: [PHASE_COMPLETED_PREFIX],
    });
    const runs = await implementerRuns(source, rows, bounceRateSince(now));
    const r = computeBounceRate(rows, now, runs);
    const fmt = (w: typeof r.today) =>
      `${w.bounces}件 / ${w.phases}段階${w.rate === null ? '' : `（${w.rate.toFixed(2)}）`}`;
    return {
      lines: [
        `当日: ${fmt(r.today)}`,
        `基準（前の7日）: ${fmt(r.baseline)}`,
        breakdownLine('当日', r.today.codeChange),
        breakdownLine('基準（前の7日）', r.baseline.codeChange),
        `判定: ${DIRECTION_TEXT[r.direction]}`,
        ...(r.topKinds.length
          ? [`多い理由: ${r.topKinds.map((k) => `${k.kind} ${k.count}件`).join('、')}`]
          : []),
      ],
      notes: [r.definition, BREAKDOWN_NOTE, ...incompleteNotes(rows)],
    };
  });
  const recent = await section('bounces', async () => {
    const rows = await source.listTransitions({
      since: new Date(now.getTime() - DAY_MS),
      causes: BOUNCE_NUMERATOR_CAUSES,
    });
    return {
      lines: rows.length
        ? rows
            .slice(-5)
            .map((r) => `#${r.taskId} ${r.cause}: ${reasonOf(r.metadata) || '理由の記録なし'}`)
        : ['直近24時間の差し戻しはありません'],
      ...(incompleteNotes(rows).length ? { notes: incompleteNotes(rows) } : {}),
    };
  });
  return [rate, recent];
}

export async function ci(source: StatusSource): Promise<StatusSection[]> {
  const now = source.now();
  return [
    await awaitingCi(source, null),
    await section('ci', async () => {
      const rows = await source.listTransitions(ciQuery(new Date(now.getTime() - DAY_MS)));
      return {
        lines: rows.length ? rows.slice(-10).map(ciLine) : ['直近24時間の CI の記録はありません'],
        ...(incompleteNotes(rows).length ? { notes: incompleteNotes(rows) } : {}),
      };
    }),
  ];
}
