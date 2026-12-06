/**
 * light-seat-ledger.test
 *
 * The switch criteria of the light jury seats (at least 50 judged shadow rows,
 * 98% agreement, bounce rate no worse than the current seats), and what the two
 * records carry. DB, timeline and the problem reader are mocked.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { LightShadowRow } from './light-seat-ledger';

type Problem = { taskId: number; kind: 'ci' | 'jury'; at: Date };
let stored: Array<{ payload: string }> = [];
let problems: Problem[] = [];
let readError: Error | null = null;
const appendEvent = mock((_e: unknown) => Promise.resolve({ id: 1 }));

type Query = { where: { id?: { gt: number } }; orderBy: { id: 'asc' | 'desc' }; take: number };
/** Honours the paging arguments, so a read that stops short is visible. */
const findMany = async (q: Query) => {
  if (readError) throw readError;
  const all = stored.map((r, i) => ({ id: i + 1, ...r }));
  const after = all.filter((r) => r.id > (q.where.id?.gt ?? 0));
  if (q.orderBy.id === 'desc') after.reverse();
  return after.slice(0, q.take);
};
mock.module('../../../../config/database', () => ({
  prisma: { timelineEvent: { findMany: mock(findMany) } },
}));
mock.module('../../../memory/timeline', () => ({ appendEvent }));
mock.module('../../../workflow/verifier-tier-relief/relief-ledger', () => ({
  loadProblems: mock(async (ids: number[]) => problems.filter((p) => ids.includes(p.taskId))),
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const {
  aggregateLightLedger,
  isSampledReview,
  loadLightSeatLedger,
  recordLightShadow,
  recordLightSaved,
} = await import('./light-seat-ledger');

const KEY = 'codex:sol+claude:sonnet';
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

function row(n: number, over: Partial<LightShadowRow> = {}): LightShadowRow {
  const heavyVerdict = over.heavyVerdict ?? 'pass';
  const lightVerdict = over.lightVerdict ?? 'pass';
  return {
    taskId: n,
    diffFingerprint: `fp${n}`,
    seatKey: KEY,
    reviewedAt: at(n),
    kinds: { docs: 1 },
    sampled: false,
    match: heavyVerdict === lightVerdict,
    ...over,
    heavyVerdict,
    lightVerdict,
  };
}
const rows = (count: number, from = 1) => Array.from({ length: count }, (_, i) => row(from + i));

beforeEach(() => {
  stored = [];
  problems = [];
  readError = null;
  appendEvent.mockClear();
});

describe('aggregateLightLedger', () => {
  it('49件は未達、50件で達成', () => {
    expect(aggregateLightLedger(rows(49), [], KEY).satisfied).toBe(false);
    const summary = aggregateLightLedger(rows(50), [], KEY);
    expect(summary).toMatchObject({ matched: 50, mismatched: 0, unknown: 0, satisfied: true });
  });

  it('一致率は 98% ちょうどで達成、下回ると未達', () => {
    const miss = (n: number) => row(n, { heavyVerdict: 'pass', lightVerdict: 'fail' });
    const exact = [...rows(49), miss(50)];
    expect(aggregateLightLedger(exact, [], KEY)).toMatchObject({
      matched: 49,
      mismatched: 1,
      agreement: 0.98,
      satisfied: true,
    });
    const below = [...rows(48), miss(49), miss(50)];
    expect(aggregateLightLedger(below, [], KEY).satisfied).toBe(false);
  });

  it('軽い席の差し戻し率が今の席を上回れば未達', () => {
    const list = [...rows(99), row(100, { heavyVerdict: 'fail', lightVerdict: 'pass' })];
    const summary = aggregateLightLedger(list, [], KEY);
    expect(summary).toMatchObject({
      lightPassed: 100,
      lightBounced: 1,
      heavyPassed: 99,
      heavyBounced: 0,
      lightByKind: { jury: 1 },
      satisfied: false,
    });
  });

  it('両方の席が通した後の問題は両方に数え、率が同じなら達成', () => {
    const summary = aggregateLightLedger(
      rows(50),
      [{ taskId: 3, kind: 'ci', at: new Date(at(900)) }],
      KEY,
    );
    expect(summary).toMatchObject({ lightBounced: 1, heavyBounced: 1, satisfied: true });
    expect(summary.heavyByKind).toEqual({ ci: 1 });
  });

  it('判定より前と同じ時刻の問題は数えない', () => {
    const summary = aggregateLightLedger(
      rows(50),
      [
        { taskId: 3, kind: 'ci', at: new Date(at(3)) },
        { taskId: 4, kind: 'ci', at: new Date(at(0)) },
      ],
      KEY,
    );
    expect(summary).toMatchObject({ lightBounced: 0, heavyBounced: 0 });
  });

  it('どちらかの pass が 0 件なら未達', () => {
    const list = Array.from({ length: 50 }, (_, i) =>
      row(i + 1, { heavyVerdict: 'fail', lightVerdict: 'fail' }),
    );
    expect(aggregateLightLedger(list, [], KEY)).toMatchObject({ agreement: 1, satisfied: false });
  });

  it('unknown は分母から外し、hold は不一致に数える', () => {
    const summary = aggregateLightLedger(
      [
        row(1),
        row(2, { lightVerdict: 'unknown', match: null }),
        row(3, { heavyVerdict: 'unknown', match: null }),
        row(4, { heavyVerdict: 'hold' }),
      ],
      [],
      KEY,
    );
    expect(summary).toMatchObject({ matched: 1, mismatched: 1, unknown: 2 });
  });

  it('同じ taskId と差分は最古の1件、別の席の組は数えない', () => {
    const duplicate = row(1, { reviewedAt: at(500), lightVerdict: 'fail' });
    const other = row(2, { seatKey: 'other' });
    expect(aggregateLightLedger([duplicate, row(1), other], [], KEY)).toMatchObject({
      matched: 1,
      mismatched: 0,
    });
  });

  it('直近100件の窓: 古い不一致は外れ、新しい不一致は効く', () => {
    const misses = (from: number) =>
      Array.from({ length: 5 }, (_, i) => row(from + i, { lightVerdict: 'fail' }));
    expect(aggregateLightLedger([...misses(1), ...rows(100, 10)], [], KEY)).toMatchObject({
      matched: 100,
      mismatched: 0,
      satisfied: true,
    });
    expect(aggregateLightLedger([...rows(100), ...misses(200)], [], KEY).satisfied).toBe(false);
  });

  it('0件は未達で率は null', () => {
    expect(aggregateLightLedger([], [], KEY)).toMatchObject({ agreement: null, satisfied: false });
  });
});

describe('記録', () => {
  const written = () =>
    (appendEvent.mock.calls as unknown as Array<[Record<string, unknown>]>).map(
      (c) => c[0],
    ) as Array<{
      eventType: string;
      correlationId: string;
      payload: Record<string, unknown> & { summary: Record<string, unknown> | null };
    }>;

  it('影の記録に taskId・一致と、その行を含む件数が入る（createdAt でなく reviewedAt で問題を比べる）', async () => {
    stored = [{ payload: JSON.stringify(row(1)) }, { payload: 'broken' }];
    problems = [{ taskId: 1, kind: 'ci', at: new Date(at(900)) }];
    const { match: _match, ...entry } = row(2, { lightVerdict: 'fail' });
    await recordLightShadow(entry);
    const [event] = written();
    expect(event.eventType).toBe('light_seat_shadow');
    expect(event.correlationId).toBe('task-2');
    expect(event.payload).toMatchObject({
      taskId: 2,
      heavyVerdict: 'pass',
      lightVerdict: 'fail',
      match: false,
    });
    expect(event.payload.summary).toMatchObject({
      matched: 1,
      mismatched: 1,
      unknown: 0,
      lightPassed: 1,
      lightBounced: 1,
      heavyPassed: 2,
      heavyBounced: 1,
    });
  });

  it('台帳が読めなくても行は残し、summary は null', async () => {
    readError = new Error('db down');
    const { match: _match, ...entry } = row(7);
    await recordLightShadow(entry);
    expect(written()[0].payload).toMatchObject({ taskId: 7, summary: null });
    await expect(loadLightSeatLedger(KEY)).rejects.toThrow('db down');
  });

  it('省いた回数の記録に taskId と件数が入る', async () => {
    await recordLightSaved({
      taskId: 42,
      savedCalls: 2,
      diffFingerprint: 'fp',
      seatKey: KEY,
      replacedModels: ['a', 'b'],
      lightModels: ['c', 'd'],
      kinds: { docs: 1 },
      summary: aggregateLightLedger(rows(50), [], KEY),
    });
    const [event] = written();
    expect(event.eventType).toBe('light_seat_saved');
    expect(event.payload).toMatchObject({ taskId: 42, savedCalls: 2 });
    expect(event.payload.summary).toMatchObject({ matched: 50 });
  });

  it('書き込みの失敗は呼び出し元に投げない', async () => {
    appendEvent.mockImplementationOnce(() => Promise.reject(new Error('locked')));
    const { match: _match, ...entry } = row(1);
    await expect(recordLightShadow(entry)).resolves.toBeUndefined();
  });
});

describe('台帳の読み取り範囲', () => {
  const keep = (list: LightShadowRow[]) => list.map((r) => ({ payload: JSON.stringify(r) }));
  /** Fifty diffs reviewed `rounds` times; only the very first record disagrees. */
  const repeated = (rounds: number) =>
    Array.from({ length: rounds * 50 }, (_, i) =>
      row((i % 50) + 1, {
        reviewedAt: at(i),
        ...(i === 0 ? { heavyVerdict: 'fail' as const, match: false } : {}),
      }),
    );

  it('1000行を超えても最古の不一致が残り、後の一致する重複に置き換わらない', async () => {
    const others = Array.from({ length: 1200 }, (_, i) => row(i + 1, { seatKey: 'other' }));
    stored = keep([...repeated(21), ...others]);
    const summary = await loadLightSeatLedger(KEY);
    expect(summary).toMatchObject({
      matched: 49,
      mismatched: 1,
      lightPassed: 50,
      lightBounced: 1,
      satisfied: false,
    });
  });

  it('ちょうど1000行・2000行の区切りでも欠けない', async () => {
    for (const rounds of [20, 40]) {
      stored = keep(repeated(rounds));
      expect(await loadLightSeatLedger(KEY)).toMatchObject({ matched: 49, mismatched: 1 });
    }
  });
});

describe('isSampledReview', () => {
  it('同じ入力は同じ結果で、およそ5件に1件', () => {
    const picks = Array.from({ length: 1000 }, (_, i) => isSampledReview(i, 'fp'));
    expect(picks).toEqual(Array.from({ length: 1000 }, (_, i) => isSampledReview(i, 'fp')));
    const share = picks.filter(Boolean).length / 1000;
    expect(share).toBeGreaterThan(0.15);
    expect(share).toBeLessThan(0.25);
  });
});
