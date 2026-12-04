/**
 * ask-rapi-section.test
 *
 * Task 1605: the daily report's mid-run question section. The summary and its
 * numbers (answered share, share of re-runs avoided, response time next to the
 * wait of a stopped question, what followed), and that runDailyReport puts the
 * section in the body and in `metadata.sections.askRapi`.
 */
import { beforeEach, describe, expect, test } from 'bun:test';

const support = await import('./daily-report-service.test-support');
const { runDailyReport, resetMocks, createNotificationMock, assistantActionFindMany } = support;
const { transitionFindMany } = support;
const { summarizeAskRapi, formatAskRapiSection } = await import('./ask-rapi-section');
const { ASK_ARGS_PREFIX } = await import('../supervision/ask-rapi/ask-rapi-store');
type StoredAsk = import('../supervision/ask-rapi/ask-rapi-store').StoredAsk;
type Record_ = StoredAsk['record'];

const T0 = new Date('2026-12-03T00:00:00Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const NOW = at(3600);

let nextId = 1;
const ask = (over: Partial<Record_>): StoredAsk => {
  const id = nextId++;
  const record: Record_ = {
    version: 1,
    kind: 'ask_rapi',
    key: `ask:${id}`,
    taskId: 1,
    executionId: 1,
    askIndex: 1,
    askedAt: at(0).toISOString(),
    deadlineAt: at(120).toISOString(),
    finishedAt: at(10).toISOString(),
    questionSha256: 'x',
    questionKind: 'execution_continuation',
    category: 'design_choice',
    questions: null,
    outcome: 'answered',
    reason: null,
    answeredBy: 'rapi',
    answerText: 'A',
    matchedRecommendation: true,
    lastTransitionIdAtAsk: 10,
    ...over,
  };
  return { id, status: record.outcome === 'answered' ? 'executed' : 'refused', record };
};
const tr = (
  id: number,
  taskId: number,
  from: string | null,
  to: string,
  s: number,
  cause = 'x',
) => ({
  id,
  taskId,
  cause,
  fromStatus: from,
  toStatus: to,
  createdAt: at(s),
});

describe('summarizeAskRapi', () => {
  test('nothing asked and no pause: zeros, no division by zero', () => {
    const s = summarizeAskRapi({
      asks: [],
      unreadable: 0,
      transitions: [],
      pauses: [],
      taskStatus: new Map(),
      now: NOW,
    });
    expect(s.total).toBe(0);
    expect(s.pauseWait).toEqual({ count: 0, medianMs: null, maxMs: null, unanswered: 0 });
    const text = formatAskRapiSection(s);
    expect(text).toContain('ラピがその場で答えた割合 | —（0件）');
  });

  test('a mixed day: counts, shares, reasons, times and what followed', () => {
    const asks = [
      ask({ finishedAt: at(10).toISOString() }),
      ask({ finishedAt: at(30).toISOString(), matchedRecommendation: false, taskId: 2 }),
      ask({
        outcome: 'refused',
        reason: 'kind_disabled',
        finishedAt: at(0).toISOString(),
        answerText: null,
      }),
      ask({ outcome: 'timed_out', reason: 'deadline_passed', finishedAt: at(121).toISOString() }),
      // Left pending past its deadline (a restart): counted as timed out.
      ask({ outcome: 'pending', finishedAt: null }),
    ];
    const pause = tr(20, 3, 'in_progress', 'awaiting_question', 100);
    const transitions = [
      tr(11, 1, 'in_progress', 'in_progress', 50, 'verify_repair'),
      tr(12, 2, 'in_progress', 'completed', 60),
      pause,
      tr(21, 3, 'awaiting_question', 'in_progress', 400),
    ];
    const s = summarizeAskRapi({
      asks,
      unreadable: 1,
      transitions,
      pauses: [pause, tr(30, 4, 'in_progress', 'awaiting_question', 200)],
      taskStatus: new Map([
        [1, 'in_progress'],
        [2, 'completed'],
      ]),
      now: NOW,
    });
    expect(s.byOutcome).toEqual({
      pending: 0,
      answered: 2,
      refused: 1,
      timed_out: 2,
      unavailable: 0,
    });
    expect(s.refusedByReason).toEqual({ kind_disabled: 1, deadline_passed: 2 });
    expect(s.responseByOutcome.answered).toEqual({ count: 2, medianMs: 20_000, maxMs: 30_000 });
    expect(s.pauseWait).toEqual({ count: 1, medianMs: 300_000, maxMs: 300_000, unanswered: 1 });
    expect(s.afterAnswers).toEqual({ bounced: 1, reQuestioned: 0, completed: 1, unknown: 0 });
    expect(s.notRecommended).toBe(1);
    const text = formatAskRapiSection(s);
    expect(text).toContain('ラピがその場で答えた割合 | 40.0%（2/5）');
    expect(text).toContain(
      '段階のやり直しを避けた割合（回答 ÷ 回答＋実装中の停止） | 50.0%（2/4）',
    );
    expect(text).toContain('| ラピの応答（回答） | 2 | 20.0秒 | 30.0秒 |');
    expect(text).toContain('| 止まった質問が回答されるまで（未回答 1件） | 1 | 5.0分 | 5.0分 |');
    expect(text).toContain('推奨と違う回答 | 1件');
    expect(text).toContain('差し戻し 1件、再質問 0件、完了 1件');
    expect(text).toContain('読めなかった記録: 1件');
  });

  test('a missing task makes the outcome unknown, not a guess', () => {
    const s = summarizeAskRapi({
      asks: [ask({})],
      unreadable: 0,
      transitions: [],
      pauses: [],
      taskStatus: new Map(),
      now: NOW,
    });
    expect(s.afterAnswers.unknown).toBe(1);
  });

  test('an unreadable summary says so', () => {
    expect(formatAskRapiSection(null)).toContain('読めなかった');
  });
});

const sent = () =>
  createNotificationMock.mock.calls[0]![0] as {
    metadata: { reportMarkdown: string; sections: { askRapi: { total: number } | null } };
  };
type FindArgs = { where?: { argumentsJson?: { startsWith?: string } } };

describe('runDailyReport carries the section', () => {
  beforeEach(() => {
    resetMocks();
    transitionFindMany.mockImplementation((() => Promise.resolve([])) as () => Promise<unknown[]>);
  });

  test('the body has the section and metadata has askRapi', async () => {
    const row = ask({ askedAt: new Date().toISOString(), finishedAt: new Date().toISOString() });
    assistantActionFindMany.mockImplementation(((args: FindArgs) =>
      Promise.resolve(
        args?.where?.argumentsJson?.startsWith === ASK_ARGS_PREFIX
          ? [
              {
                id: row.id,
                status: row.status,
                argumentsJson: `{"key":"${row.record.key}"}`,
                resultJson: JSON.stringify(row.record),
              },
            ]
          : [],
      )) as () => Promise<unknown[]>);
    expect(await runDailyReport()).toBe(1);
    const n = sent();
    expect(n.metadata.reportMarkdown).toContain('## ラピへの実行中の質問');
    expect(n.metadata.reportMarkdown).toContain('ラピがその場で答えた割合 | 100.0%（1/1）');
    expect(n.metadata.sections.askRapi?.total).toBe(1);
  });

  test('a failing read leaves a note and the report still ships', async () => {
    assistantActionFindMany.mockImplementation(((args: FindArgs) =>
      args?.where?.argumentsJson?.startsWith === ASK_ARGS_PREFIX
        ? Promise.reject(new Error('db down'))
        : Promise.resolve([])) as () => Promise<unknown[]>);
    expect(await runDailyReport()).toBe(1);
    expect(sent().metadata.reportMarkdown).toContain('ラピへの実行中の質問の記録を読めなかった');
    expect(sent().metadata.sections.askRapi).toBeNull();
  });
});
