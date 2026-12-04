/**
 * ask-rapi-section
 *
 * The daily report's section on questions running implementers asked ラピ
 * (task 1605): how many ラピ answered in place and the share that avoided a
 * re-run, why the rest were refused, ラピ's response time next to how long a
 * question that stopped the task waited for its answer (decision d4), and what
 * happened after the answers, including those that differed from the
 * recommendation (decision d2: watched here, not fed to the demotion).
 * Appended after the AI polish so its numbers are never rewritten.
 */
import { createLogger } from '../../config/logger';
import { computeOutcome } from '../supervision/answer-records/answer-record-outcome';
import type { AskRapiOutcome } from '../supervision/answer-records/answer-record-types';
import type { AskRapiStoreDb, StoredAsk } from '../supervision/ask-rapi/ask-rapi-store';

const log = createLogger('reporting:ask-rapi');

const HEAD = '## ラピへの実行中の質問';

/** Median and maximum of a set of durations. */
export interface Durations {
  count: number;
  medianMs: number | null;
  maxMs: number | null;
}

/** One day of mid-run questions. */
export interface AskRapiSummary {
  total: number;
  byOutcome: Record<AskRapiOutcome, number>;
  refusedByReason: Record<string, number>;
  /** Implementer pauses (in_progress → awaiting_question) in the window. */
  pauses: number;
  /** ラピ's response time by outcome (asked → settled). */
  responseByOutcome: Partial<Record<AskRapiOutcome, Durations>>;
  /** How long a pause waited for its answer, and how many are still waiting. */
  pauseWait: Durations & { unanswered: number };
  /** What followed the answered questions. */
  afterAnswers: { bounced: number; reQuestioned: number; completed: number; unknown: number };
  /** Answered with a choice other than the recommendation. */
  notRecommended: number;
  unreadable: number;
}

/** A transition as the summary reads it. */
export interface SummaryTransition {
  id: number;
  taskId: number;
  cause: string;
  fromStatus: string | null;
  toStatus: string;
  createdAt: Date;
}

/** Input of {@link summarizeAskRapi}. */
export interface SummaryInput {
  asks: StoredAsk[];
  unreadable: number;
  /** Every transition of the tasks involved (asks and pauses), any order. */
  transitions: SummaryTransition[];
  /** Pauses of implementers in the window. */
  pauses: SummaryTransition[];
  /** `Task.workflowStatus` by task id; a missing task is absent. */
  taskStatus: Map<number, string | null>;
  now: Date;
}

function durations(values: number[]): Durations {
  if (values.length === 0) return { count: 0, medianMs: null, maxMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianMs = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { count: values.length, medianMs, maxMs: sorted[sorted.length - 1] };
}

/** The outcome an ask stands at; a pending one past its deadline is timed out. */
const outcomeOf = (a: StoredAsk, now: Date): AskRapiOutcome =>
  a.record.outcome === 'pending' && now.getTime() > new Date(a.record.deadlineAt).getTime()
    ? 'timed_out'
    : a.record.outcome;

/**
 * Summarise one window. Pure.
 *
 * @param input - Asks, transitions, pauses and task statuses. / 記録と遷移
 * @returns The summary. / 集計
 */
export function summarizeAskRapi(input: SummaryInput): AskRapiSummary {
  const { now } = input;
  const byOutcome: Record<AskRapiOutcome, number> = {
    pending: 0,
    answered: 0,
    refused: 0,
    timed_out: 0,
    unavailable: 0,
  };
  const refusedByReason: Record<string, number> = {};
  const times: Partial<Record<AskRapiOutcome, number[]>> = {};
  const afterAnswers = { bounced: 0, reQuestioned: 0, completed: 0, unknown: 0 };
  let notRecommended = 0;
  for (const ask of input.asks) {
    const outcome = outcomeOf(ask, now);
    byOutcome[outcome] += 1;
    const r = ask.record;
    if (outcome !== 'answered' && outcome !== 'pending') {
      const why = r.reason ?? (outcome === 'timed_out' ? 'deadline_passed' : 'unknown');
      refusedByReason[why] = (refusedByReason[why] ?? 0) + 1;
    }
    if (r.finishedAt) {
      (times[outcome] ??= []).push(
        new Date(r.finishedAt).getTime() - new Date(r.askedAt).getTime(),
      );
    }
    if (outcome !== 'answered') continue;
    if (r.matchedRecommendation === false) notRecommended += 1;
    const { outcome: after, unknown } = computeOutcome({
      lastAnswerId: r.lastTransitionIdAtAsk ?? 0,
      windowEndId: Number.MAX_SAFE_INTEGER,
      transitions: input.transitions.filter((t) => t.taskId === r.taskId),
      taskStatus: input.taskStatus.has(r.taskId) ? input.taskStatus.get(r.taskId) : undefined,
      now,
    });
    if (unknown) afterAnswers.unknown += 1;
    if ((after.bounceCount ?? 0) > 0) afterAnswers.bounced += 1;
    if (after.reQuestioned) afterAnswers.reQuestioned += 1;
    if (after.completed) afterAnswers.completed += 1;
  }
  const waits: number[] = [];
  let unanswered = 0;
  for (const p of input.pauses) {
    const next = input.transitions
      .filter((t) => t.taskId === p.taskId && t.id > p.id && t.fromStatus === 'awaiting_question')
      .sort((a, b) => a.id - b.id)[0];
    if (next) waits.push(next.createdAt.getTime() - p.createdAt.getTime());
    else unanswered += 1;
  }
  const responseByOutcome: AskRapiSummary['responseByOutcome'] = {};
  for (const [k, v] of Object.entries(times)) responseByOutcome[k as AskRapiOutcome] = durations(v);
  return {
    total: input.asks.length,
    byOutcome,
    refusedByReason,
    pauses: input.pauses.length,
    responseByOutcome,
    pauseWait: { ...durations(waits), unanswered },
    afterAnswers,
    notRecommended,
    unreadable: input.unreadable,
  };
}

const pct = (n: number, d: number) =>
  d === 0 ? '—（0件）' : `${((n / d) * 100).toFixed(1)}%（${n}/${d}）`;
const dur = (ms: number | null) =>
  ms === null ? '—' : ms < 60_000 ? `${(ms / 1000).toFixed(1)}秒` : `${(ms / 60_000).toFixed(1)}分`;
const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;
const OUTCOME_LABEL: Record<AskRapiOutcome, string> = {
  pending: '待ち',
  answered: '回答',
  refused: '断り',
  timed_out: '時間切れ',
  unavailable: '利用不可',
};

/**
 * Render the section.
 *
 * @param s - Summary, or null when it could not be read. / 集計
 * @returns Markdown section. / Markdown の節
 */
export function formatAskRapiSection(s: AskRapiSummary | null): string {
  if (!s) return `${HEAD}\n\nラピへの実行中の質問の記録を読めなかったため、集計できませんでした。`;
  const a = s.byOutcome.answered;
  const reasons = Object.entries(s.refusedByReason)
    .sort((x, y) => y[1] - x[1])
    .map(([k, n]) => `${k} ${n}件`)
    .join('、');
  return [
    HEAD,
    '',
    row(['指標', '値']),
    row(['---', '---']),
    row(['受け付けた質問', `${s.total}件`]),
    row(['ラピがその場で答えた割合', pct(a, s.total)]),
    row(['段階のやり直しを避けた割合（回答 ÷ 回答＋実装中の停止）', pct(a, a + s.pauses)]),
    row(['実装中の停止（question.md）', `${s.pauses}件`]),
    row([
      '結果の内訳',
      (Object.keys(OUTCOME_LABEL) as AskRapiOutcome[])
        .map((k) => `${OUTCOME_LABEL[k]} ${s.byOutcome[k]}件`)
        .join('、'),
    ]),
    row(['断った理由', reasons || 'なし']),
    row(['推奨と違う回答', `${s.notRecommended}件`]),
    row([
      '回答のその後',
      `差し戻し ${s.afterAnswers.bounced}件、再質問 ${s.afterAnswers.reQuestioned}件、完了 ${s.afterAnswers.completed}件、不明 ${s.afterAnswers.unknown}件`,
    ]),
    '',
    '質問1件あたりの待ち時間:',
    '',
    row(['待ち', '件数', '中央値', '最大']),
    row(['---', '---', '---', '---']),
    ...(Object.entries(s.responseByOutcome) as [AskRapiOutcome, Durations][]).map(([k, d]) =>
      row([`ラピの応答（${OUTCOME_LABEL[k]}）`, d.count, dur(d.medianMs), dur(d.maxMs)]),
    ),
    row([
      `止まった質問が回答されるまで（未回答 ${s.pauseWait.unanswered}件）`,
      s.pauseWait.count,
      dur(s.pauseWait.medianMs),
      dur(s.pauseWait.maxMs),
    ]),
    ...(s.unreadable > 0 ? ['', `読めなかった記録: ${s.unreadable}件`] : []),
  ].join('\n');
}

/**
 * Append the section to the report body.
 *
 * @param body - Report Markdown. / レポート本文
 * @param s - Summary or null. / 集計
 * @returns Body plus the section. / 節を足した本文
 */
export function appendAskRapiSection(body: string, s: AskRapiSummary | null): string {
  return `${body.trimEnd()}\n\n${formatAskRapiSection(s)}`;
}

/** The Prisma slice the loader reads. */
interface ReportDb extends Pick<AskRapiStoreDb, 'assistantAction'> {
  workflowTransition: { findMany(args: unknown): Promise<SummaryTransition[]> };
  task: { findMany(args: unknown): Promise<{ id: number; workflowStatus: string | null }[]> };
}

/**
 * Read the window and summarise it. Never throws, so the report still ships.
 *
 * @param windowStart - Window start. / 集計の開始時刻
 * @param now - Window end and the time outcomes are read at. / 集計の終了時刻
 * @returns Summary, or null when it cannot be read. / 集計
 */
export async function loadAskRapiSummary(
  windowStart: Date,
  now = new Date(),
): Promise<AskRapiSummary | null> {
  try {
    const [{ prisma }, { listAsksSince }] = await Promise.all([
      import('../../config/database'),
      import('../supervision/ask-rapi/ask-rapi-store'),
    ]);
    const db = prisma as unknown as ReportDb;
    const { asks, unreadable } = await listAsksSince(db, windowStart);
    const select = {
      id: true,
      taskId: true,
      cause: true,
      fromStatus: true,
      toStatus: true,
      createdAt: true,
    };
    const pauses = await db.workflowTransition.findMany({
      where: {
        fromStatus: 'in_progress',
        toStatus: 'awaiting_question',
        createdAt: { gte: windowStart },
      },
      select,
    });
    const answeredTasks = [
      ...new Set(asks.filter((a) => a.record.outcome === 'answered').map((a) => a.record.taskId)),
    ];
    const ids = [...new Set([...answeredTasks, ...pauses.map((p) => p.taskId)])];
    const transitions = ids.length
      ? await db.workflowTransition.findMany({
          where: { taskId: { in: ids } },
          select,
          orderBy: { id: 'asc' },
        })
      : [];
    const tasks = answeredTasks.length
      ? await db.task.findMany({
          where: { id: { in: answeredTasks } },
          select: { id: true, workflowStatus: true },
        })
      : [];
    return summarizeAskRapi({
      asks,
      unreadable,
      transitions,
      pauses,
      taskStatus: new Map(tasks.map((t) => [t.id, t.workflowStatus])),
      now,
    });
  } catch (err) {
    log.warn({ err }, '[daily-report] Ask-ラピ summary unavailable');
    return null;
  }
}
