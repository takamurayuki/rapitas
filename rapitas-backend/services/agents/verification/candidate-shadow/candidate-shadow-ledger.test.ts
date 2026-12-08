/**
 * candidate-shadow-ledger.test
 *
 * The per-candidate criteria (50 records, 98% agreement, bounce rate no higher
 * than the current reviewer), the daily reservation and the reading / writing
 * of the records. The real SQLite behaviour is covered by
 * tests/services/candidate-shadow-reservation.sqlite.test.ts.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { TierProblem } from '../../../workflow/verifier-tier-relief/relief-ledger';
import type { CandidateShadowRow } from './candidate-shadow-types';

type Event = {
  id: number;
  eventType: string;
  actorId?: string;
  payload: string;
  createdAt: Date;
};
let stored: Event[] = [];
let readError: Error | null = null;
let afterPage: (() => void) | null = null;
type Where = {
  eventType: string;
  id?: { gt?: number; lte?: number };
  createdAt?: { gte: Date; lt: Date };
};
const db = {
  timelineEvent: {
    findFirst: mock(async () => stored.at(-1) ?? null),
    findMany: mock(async (q: { where: Where; take?: number }) => {
      if (readError) throw readError;
      const { eventType, id, createdAt } = q.where;
      const page = stored
        .filter((e) => e.eventType === eventType)
        .filter((e) => e.id > (id?.gt ?? 0) && e.id <= (id?.lte ?? Infinity))
        .filter((e) => !createdAt || (e.createdAt >= createdAt.gte && e.createdAt < createdAt.lt))
        .slice(0, q.take ?? stored.length);
      afterPage?.();
      return page;
    }),
    create: mock(async (q: { data: Omit<Event, 'id'> }) => {
      stored.push({ id: stored.length + 1, ...q.data });
      return { id: stored.length };
    }),
  },
  $transaction: async (op: (tx: unknown) => unknown): Promise<unknown> => op(db),
};
mock.module('../../../../config/database', () => ({ prisma: db }));
let appendError: Error | null = null;
const appendEvent = mock(async (_e: { eventType: string; payload: unknown }) => {
  if (appendError) throw appendError;
  return { id: 1 };
});
mock.module('../../../memory/timeline', () => ({ appendEvent }));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { evaluateCandidates, loadCandidateSummaries, recordCandidateRow, reserveShadowRun } =
  await import('./candidate-shadow-ledger');

const KEY = 'codex:gpt-a';
const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i));

function row(i: number, over: Partial<CandidateShadowRow> = {}): CandidateShadowRow {
  return {
    taskId: 1000 + i,
    role: 'reviewer-1',
    candidateKey: KEY,
    currentVerdict: 'pass',
    candidateVerdict: 'pass',
    match: true,
    candidateOnlyHashes: [],
    currentOnlyHashes: [],
    uncriteriaCount: { candidate: 0, current: 0 },
    currentDurationMs: 200,
    candidateDurationMs: 100,
    currentTokens: 20,
    candidateTokens: 10,
    diffFingerprint: `fp-${i}`,
    reviewedAt: at(i).toISOString(),
    ...over,
  };
}
const rows = (n: number, over: (i: number) => Partial<CandidateShadowRow> = () => ({})) =>
  Array.from({ length: n }, (_, i) => row(i, over(i)));
const bounce = (i: number): TierProblem => ({ taskId: 1000 + i, kind: 'ci', at: at(i + 1000) });
const only = (list: CandidateShadowRow[], problems: TierProblem[] = []) =>
  evaluateCandidates(list, problems)[0];

beforeEach(() => {
  stored = [];
  readError = null;
  afterPage = null;
  appendError = null;
  appendEvent.mockClear();
});

describe('候補ごとの基準', () => {
  it('候補別の50件・98パーセント・差し戻し率の境界', () => {
    expect(only(rows(49)).meetsCriteria).toBe(false);
    expect(only(rows(50))).toMatchObject({
      candidateKey: KEY,
      count: 50,
      agreement: 1,
      candidateBounceRate: 0,
      currentBounceRate: 0,
      avgCandidateDurationMs: 100,
      avgCurrentDurationMs: 200,
      avgCandidateTokens: 10,
      avgCurrentTokens: 20,
      meetsCriteria: true,
    });
  });

  it('一致率 97% は未達、98% は達成', () => {
    const disagree = (n: number) => (i: number) =>
      i < n
        ? { currentVerdict: 'pass' as const, candidateVerdict: 'fail' as const, match: false }
        : {};
    expect(only(rows(100, disagree(3)))).toMatchObject({ agreement: 0.97, meetsCriteria: false });
    expect(only(rows(100, disagree(2)))).toMatchObject({ agreement: 0.98, meetsCriteria: true });
  });

  it('差し戻し率が今より高ければ未達、同じ・低ければ達成', () => {
    // Row 0: the current reviewer failed what the candidate passed — a miss.
    const missed = rows(100, (i) =>
      i === 0 ? { currentVerdict: 'fail' as const, match: false } : {},
    );
    expect(only(missed)).toMatchObject({ candidateBounced: 1, currentBounced: 0 });
    expect(only(missed).meetsCriteria).toBe(false);
    // The same task bounced later counts once on each passing side.
    expect(only(rows(50), [bounce(1)])).toMatchObject({
      candidateBounced: 1,
      currentBounced: 1,
      meetsCriteria: true,
    });
    const lower = rows(100, (i) =>
      i === 1 ? { candidateVerdict: 'fail' as const, match: false } : {},
    );
    expect(only(lower, [bounce(1)])).toMatchObject({
      candidateBounced: 0,
      currentBounced: 1,
      meetsCriteria: true,
    });
  });

  it('判定より前の問題は差し戻しに数えない', () => {
    const early: TierProblem = { taskId: 1001, kind: 'ci', at: at(0) };
    expect(only(rows(50), [early])).toMatchObject({ currentBounced: 0, candidateBounced: 0 });
  });

  it('unknown の行は一致率の分母に入れない', () => {
    const list = rows(51, (i) =>
      i === 0 ? { candidateVerdict: 'unknown' as const, match: null } : {},
    );
    expect(only(list)).toMatchObject({ count: 50, unknown: 1, agreement: 1 });
  });

  it('再レビューを役割単位で一度だけ集計する', () => {
    const first = row(1, { candidateVerdict: 'fail', match: false });
    const again = row(1, { reviewedAt: at(99).toISOString() });
    expect(only([again, first])).toMatchObject({ count: 1, matched: 0, mismatched: 1 });
    // Same instant: the row stored first is the one kept.
    expect(only([first, row(1)])).toMatchObject({ count: 1, matched: 0 });
    expect(only([first, row(1, { role: 'reviewer-2' })]).count).toBe(2);
  });

  it('候補どうしは混ざらず、記録の無い候補も未達として返る', () => {
    const list = [...rows(50), row(900, { candidateKey: 'codex:gpt-b', match: false })];
    const summaries = evaluateCandidates(list, [], ['codex:gpt-c']);
    expect(summaries.map((s) => [s.candidateKey, s.count, s.meetsCriteria])).toEqual([
      [KEY, 50, true],
      ['codex:gpt-b', 1, false],
      ['codex:gpt-c', 0, false],
    ]);
    expect(evaluateCandidates([], [])).toEqual([]);
  });

  it('基準番号の無い指摘は片方だけの指摘に足さない', () => {
    const list = [
      row(1, { candidateOnlyHashes: ['a', 'b'], uncriteriaCount: { candidate: 1, current: 0 } }),
      row(2, { currentOnlyHashes: ['c'], uncriteriaCount: { candidate: 0, current: 2 } }),
    ];
    expect(only(list)).toMatchObject({ candidateOnlyFindings: 2, currentOnlyFindings: 1 });
  });
});

describe('記録の読み書き', () => {
  const event = (id: number, payload: unknown, eventType = 'candidate_shadow'): Event => ({
    id,
    eventType,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    createdAt: at(id),
  });

  it('candidate_shadow の行だけを読み、壊れた行は捨てる', async () => {
    stored = [
      event(1, row(1)),
      event(2, row(2), 'light_seat_shadow'),
      event(3, '{broken'),
      event(4, { taskId: 4 }),
    ];
    const asked: number[][] = [];
    const summaries = await loadCandidateSummaries({
      loadProblems: async (ids) => {
        asked.push(ids);
        return [];
      },
    });
    expect(summaries.map((s) => [s.candidateKey, s.count])).toEqual([[KEY, 1]]);
    expect(asked).toEqual([[1001]]);
  });

  it('1000 件を超えても全部読む', async () => {
    stored = Array.from({ length: 1001 }, (_, i) => event(i + 1, row(i)));
    const taskIds: number[] = [];
    await loadCandidateSummaries({
      loadProblems: async (ids) => {
        taskIds.push(...ids);
        return [];
      },
    });
    expect(taskIds).toHaveLength(1001);
  });

  it('記録が読めなければ例外にする（部分的な数字を返さない）', async () => {
    stored = [event(1, row(1))];
    readError = new Error('db down');
    await expect(loadCandidateSummaries({ loadProblems: async () => [] })).rejects.toThrow(
      'db down',
    );
  });

  it('永続化した行から候補別の基準達成を返す', async () => {
    stored = rows(50).map((r, i) => event(i + 1, r));
    const [summary] = await loadCandidateSummaries({ loadProblems: async () => [] });
    expect(summary).toMatchObject({ candidateKey: KEY, count: 50, meetsCriteria: true });
  });

  it('ページ途中の追記と読取失敗で部分判定を返さない', async () => {
    stored = Array.from({ length: 1000 }, (_, i) => event(i + 1, row(i)));
    let appended = 0;
    afterPage = () => {
      if (appended++ === 0) stored.push(event(1001, row(5000)));
    };
    const taskIds: number[] = [];
    await loadCandidateSummaries({
      loadProblems: async (ids) => {
        taskIds.push(...ids);
        return [];
      },
    });
    // Rows added while reading belong to the next read.
    expect(taskIds).toHaveLength(1000);
    const broken = async () => {
      throw new Error('problems unreadable');
    };
    await expect(loadCandidateSummaries({ loadProblems: broken })).rejects.toThrow('unreadable');
  });

  it('candidate_shadow として書き、書けなくても例外を出さない', async () => {
    await recordCandidateRow(row(1));
    expect(appendEvent.mock.calls[0]![0]).toMatchObject({
      eventType: 'candidate_shadow',
      correlationId: 'task-1001',
    });
    appendError = new Error('disk full');
    await recordCandidateRow(row(2));
  });
});

describe('日次の予約', () => {
  const noon = new Date(2026, 11, 7, 12);
  const reserve = (cap: number, clock: () => Date = () => noon) =>
    reserveShadowRun({ cap, taskId: 1, candidateKey: KEY, diffFingerprint: 'fp', clock });
  const comparison = (id: number, over: Partial<CandidateShadowRow>): Event => ({
    id,
    eventType: 'candidate_shadow',
    payload: JSON.stringify(row(1, over)),
    createdAt: noon,
  });

  it('上限ちょうどで止め、上限 0 は読みもしない', async () => {
    expect(typeof (await reserve(1))).toBe('string');
    expect(await reserve(1)).toBeNull();
    db.timelineEvent.findMany.mockClear();
    expect(await reserve(0)).toBeNull();
    expect(db.timelineEvent.findMany).not.toHaveBeenCalled();
  });

  it('予約の無い旧形式の比較は 1 回と数え、予約つきの比較は二重に数えない', async () => {
    stored = [
      comparison(1, {}),
      comparison(2, { role: 'reviewer-2' }),
      comparison(3, { reservationId: 'r' }),
    ];
    expect(typeof (await reserve(2))).toBe('string');
    expect(await reserve(2)).toBeNull();
  });

  it('予約の行は比較として集計しない', async () => {
    await reserve(5);
    expect(await loadCandidateSummaries({ loadProblems: async () => [] })).toEqual([]);
  });

  it('日付をまたいだ予約で次の日の枠を越えない', async () => {
    const late = new Date(2026, 11, 7, 23, 59, 59);
    const next = new Date(2026, 11, 8, 0, 0, 0);
    const ticks = [late, next];
    // Committed on the old day, finished on the new one: not started.
    expect(await reserve(1, () => ticks.shift() ?? next)).toBeNull();
    expect(typeof (await reserve(1, () => next))).toBe('string');
    expect(await reserve(1, () => next)).toBeNull();
  });

  it('予約できなければ例外にする（起動しない側）', async () => {
    readError = new Error('db down');
    await expect(reserve(1)).rejects.toThrow('db down');
    expect(stored).toEqual([]);
  });
});
