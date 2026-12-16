/**
 * viewpoint-shadow-report tests
 *
 * Fixed records (2 rounds x 3 seats) go through the report's own entry point
 * with an injected fetch; no server is used.
 */
import { describe, expect, test } from 'bun:test';
import { fetchJuryRunIds, fetchShadowRecords } from './viewpoint-shadow-report-fetch';
import type { FetchLike } from './implementer-token-usage-fetch';
import { resolve } from 'path';
import { loadUnlistedInput } from '../check-unlisted-tests';
import { findUnlistedTests } from '../find-unlisted-tests';
import { groupRounds, main, parseArgs, renderReport } from './viewpoint-shadow-report';

const T1 = '2026-12-16T01:00:00.000Z';
const T2 = '2026-12-16T02:00:00.000Z';

const finding = (summary: string) => ({ severity: 'major', kind: 'logic_error', summary });

function seatPayload(over: Record<string, unknown> = {}) {
  return {
    kind: 'seat',
    taskId: 7,
    juryRunId: null,
    reviewedAt: T1,
    diffFingerprint: 'fp1',
    seat: 'logic',
    model: 'haiku',
    durationMs: 10,
    outcome: 'complete',
    reason: null,
    rows: [],
    productionFindings: [finding('prod one')],
    ...over,
  };
}

const issue = (target: string, summary: string, evidence = 'a.ts:1') => ({
  target,
  verdict: 'issue',
  severity: 'major',
  summary,
  evidence,
});
const ok = (target: string) => ({
  target,
  verdict: 'ok',
  severity: null,
  summary: 'fine',
  evidence: '',
});

function twoRounds(): Array<Record<string, unknown>> {
  return [
    seatPayload({ seat: 'logic', rows: [issue('AC1', 'logic broke'), ok('AC2')] }),
    seatPayload({ seat: 'tests', rows: [ok('AC1'), issue('AC2', 'no test')] }),
    seatPayload({ seat: 'failure', rows: [ok('AC1')] }),
    seatPayload({
      seat: 'logic',
      reviewedAt: T2,
      diffFingerprint: 'fp2',
      rows: [ok('AC1')],
      productionFindings: [finding('prod two')],
    }),
    seatPayload({
      seat: 'tests',
      reviewedAt: T2,
      diffFingerprint: 'fp2',
      rows: [ok('AC1')],
      productionFindings: [finding('prod two')],
    }),
    seatPayload({
      seat: 'failure',
      reviewedAt: T2,
      diffFingerprint: 'fp2',
      rows: [issue('C1', 'swallowed error')],
      productionFindings: [finding('prod two')],
    }),
  ];
}

/** A fake `GET /memory/timeline` over fixed events; pages by limit/offset. */
function timeline(events: Array<{ eventType: string; actorId?: string; payload: unknown }>) {
  const calls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams;
    const mine = events
      .map((e, i) => ({ id: i + 1, actorId: 'system', ...e }))
      .filter((e) => e.eventType === q.get('eventType'));
    const limit = Number(q.get('limit'));
    const offset = Number(q.get('offset'));
    return {
      ok: true,
      status: 200,
      json: async () => ({ events: mine.slice(offset, offset + limit), total: mine.length }),
    };
  };
  return { fetchFn, calls };
}

const shadowEvents = (payloads: Array<Record<string, unknown>>) =>
  payloads.map((payload) => ({ eventType: 'viewpoint_shadow', payload }));

describe('groupRounds / renderReport', () => {
  test('2 rounds x 3 seats: production findings and each seat issue rows line up per round', () => {
    const rounds = groupRounds(twoRounds() as never, new Map());
    expect(rounds).toHaveLength(2);
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    const [r1, r2] = text.split('## 周回 2');
    expect(r1).toContain('prod one');
    expect(r1).toContain('logic broke');
    expect(r1).toContain('no test');
    expect(r1).not.toContain('swallowed error');
    expect(r2).toContain('prod two');
    expect(r2).toContain('swallowed error');
    expect(r2).not.toContain('logic broke');
    // ok rows are not shown as issues
    expect(r1).not.toContain('fine');
  });

  test('記録が 0 件なら記録なしを出す', () => {
    expect(renderReport(7, [], { unreadable: 0, juryNote: null })).toContain('記録なし');
  });

  test('本番の指摘が空でも周回が出る', () => {
    const rounds = groupRounds([seatPayload({ productionFindings: [] })] as never, new Map());
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('## 周回 1');
    expect(text).toContain('本番の指摘: なし');
  });

  test('指紋が空なら reviewedAt で束ねる', () => {
    const rounds = groupRounds(
      [
        seatPayload({ diffFingerprint: '', seat: 'logic' }),
        seatPayload({ diffFingerprint: '', seat: 'tests' }),
        seatPayload({ diffFingerprint: '', seat: 'logic', reviewedAt: T2 }),
      ] as never,
      new Map(),
    );
    expect(rounds.map((r) => r.records.length)).toEqual([2, 1]);
  });

  test('同じ指紋の再審査は別周回', () => {
    const rounds = groupRounds(
      [seatPayload({ reviewedAt: T2 }), seatPayload({ reviewedAt: T1 })] as never,
      new Map(),
    );
    expect(rounds.map((r) => r.reviewedAt)).toEqual([T1, T2]);
  });

  test('juryRunId の 3 通り', () => {
    const byFp = new Map([['fp1', 99]]);
    const [own] = groupRounds([seatPayload({ juryRunId: 5 })] as never, byFp);
    const [matched] = groupRounds([seatPayload({ juryRunId: null })] as never, byFp);
    const [none] = groupRounds([seatPayload({ diffFingerprint: 'zz' })] as never, byFp);
    expect([own.juryRunId, matched.juryRunId, none.juryRunId]).toEqual([5, 99, null]);
    expect(renderReport(7, [none], { unreadable: 0, juryNote: null })).toContain('juryRunId: null');
  });

  test('席間の本番の指摘の不一致を注記する', () => {
    const rounds = groupRounds(
      [
        seatPayload({ seat: 'logic' }),
        seatPayload({ seat: 'tests', productionFindings: [finding('different')] }),
      ] as never,
      new Map(),
    );
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('prod one');
    expect(text).toContain('席間で本番の指摘が不一致');
  });

  test('evidence の切り詰め境界', () => {
    const rounds = groupRounds(
      [
        seatPayload({
          rows: [issue('AC1', 's', 'x'.repeat(200)), issue('AC2', 's', 'y'.repeat(201))],
        }),
      ] as never,
      new Map(),
    );
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('x'.repeat(200) + ' |');
    expect(text).toContain('y'.repeat(200) + '…');
    expect(text).not.toContain('y'.repeat(201));
  });

  test('セルの縦線とバックスラッシュはエスケープされ、表の列が増えない', () => {
    const rounds = groupRounds(
      [seatPayload({ rows: [issue('AC1', 'a\\|b | c', 'p\\q')] })] as never,
      new Map(),
    );
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('a\\\\\\|b \\| c');
    expect(text).toContain('p\\\\q');
  });

  test('不完全な席は注記になる', () => {
    const rounds = groupRounds(
      [
        seatPayload({
          seat: 'logic',
          outcome: 'incomplete',
          reason: 'rows missing',
          rows: [issue('AC1', 'ignored issue')],
        }),
        seatPayload({ seat: 'tests', outcome: 'failed', reason: 'timeout' }),
        seatPayload({ seat: 'all', outcome: 'skipped', reason: 'daily cap', rows: [] }),
      ] as never,
      new Map(),
    );
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('incomplete');
    expect(text).toContain('rows missing');
    expect(text).toContain('timeout');
    expect(text).toContain('daily cap');
    expect(text).not.toContain('ignored issue');
  });

  test('同じ席の重複記録は新しい方だけ表に出し注記する', () => {
    const rounds = groupRounds(
      [
        { ...seatPayload({ rows: [issue('AC1', 'old issue')] }), eventId: 1 },
        { ...seatPayload({ rows: [issue('AC1', 'new issue')] }), eventId: 2 },
      ] as never,
      new Map(),
    );
    const text = renderReport(7, rounds, { unreadable: 0, juryNote: null });
    expect(text).toContain('new issue');
    expect(text).not.toContain('old issue');
    expect(text).toContain('重複');
  });

  test('席が欠けた周回を注記する', () => {
    const rounds = groupRounds([seatPayload({ seat: 'logic' })] as never, new Map());
    expect(renderReport(7, rounds, { unreadable: 0, juryNote: null })).toContain('席が 3 未満');
  });

  test('読めない記録の件数を出す', () => {
    const text = renderReport(7, [], { unreadable: 2, juryNote: 'lookup failed' });
    expect(text).toContain('読めない記録: 2 件');
    expect(text).toContain('lookup failed');
  });
});

describe('fetch', () => {
  test('予約行と他タスクを除外する', async () => {
    const { fetchFn } = timeline([
      ...shadowEvents([seatPayload(), seatPayload({ taskId: 8 })]),
      {
        eventType: 'viewpoint_shadow',
        actorId: 'viewpoint-shadow:reservation',
        payload: { kind: 'reservation', taskId: 7 },
      },
      { eventType: 'viewpoint_shadow', payload: { kind: 'reservation', taskId: 7 } },
    ]);
    const { records, unreadable } = await fetchShadowRecords('http://x', 7, fetchFn);
    expect(records).toHaveLength(1);
    expect(unreadable).toBe(0);
  });

  test('2 ページにまたがって取得する', async () => {
    const many = Array.from({ length: 450 }, (_, i) => seatPayload({ reviewedAt: `t${i}` }));
    const { fetchFn, calls } = timeline(shadowEvents(many));
    const { records } = await fetchShadowRecords('http://x', 7, fetchFn);
    expect(records).toHaveLength(450);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[0]).toContain('correlationId=task-7');
  });

  test('total に届かないと例外', async () => {
    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events: [], total: 3 }),
    });
    await expect(fetchShadowRecords('http://x', 7, fetchFn)).rejects.toThrow(/0 of 3/);
  });

  test('HTTP 失敗はパスだけを出す', async () => {
    const fetchFn: FetchLike = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const error = await fetchShadowRecords('http://x', 7, fetchFn).catch((e: Error) => e);
    expect((error as Error).message).toContain('/memory/timeline');
    expect((error as Error).message).toContain('500');
    expect((error as Error).message).not.toContain('correlationId');
  });

  test('読めない記録の件数を出す(取得)', async () => {
    const { fetchFn } = timeline(shadowEvents([seatPayload(), { kind: 'seat', taskId: 7 }]));
    const { records, unreadable } = await fetchShadowRecords('http://x', 7, fetchFn);
    expect([records.length, unreadable]).toEqual([1, 1]);
  });

  test('rows や productionFindings の中の null は読めない記録として数え、正常な記録は残す', async () => {
    const { fetchFn } = timeline(
      shadowEvents([
        seatPayload({ seat: 'logic' }),
        seatPayload({ seat: 'tests', rows: [null] }),
        seatPayload({ seat: 'failure', productionFindings: [null] }),
        seatPayload({ seat: 'failure', rows: [{ verdict: 'issue' }] }),
      ]),
    );
    const { records, unreadable } = await fetchShadowRecords('http://x', 7, fetchFn);
    expect([records.length, unreadable]).toEqual([1, 3]);
  });

  test('影の記録の取得が時間切れで失敗すると fetchShadowRecords は伝播する', async () => {
    const fetchFn: FetchLike = async () => {
      throw new Error('timeout');
    };
    await expect(fetchShadowRecords('http://x', 7, fetchFn)).rejects.toThrow('timeout');
  });

  test('突き合わせの取得失敗でも空の対応と注記を返す', async () => {
    const fetchFn: FetchLike = async () => {
      throw new Error('down');
    };
    const { byFingerprint, note } = await fetchJuryRunIds('http://x', 7, fetchFn);
    expect(byFingerprint.size).toBe(0);
    expect(note).toContain('down');
  });

  test('同じ指紋の再審査は対応づけず注記する', async () => {
    const { fetchFn } = timeline([
      { eventType: 'adversarial_review', payload: { taskId: 7, diffFingerprint: 'fp1' } },
      { eventType: 'adversarial_review', payload: { taskId: 7, diffFingerprint: 'fp1' } },
      { eventType: 'adversarial_review', payload: { taskId: 7, diffFingerprint: 'fp2' } },
    ]);
    const { byFingerprint, note } = await fetchJuryRunIds('http://x', 7, fetchFn);
    expect([...byFingerprint]).toEqual([['fp2', 3]]);
    expect(note).toContain('再審査');
  });

  test('読み取り中に一覧がずれて同じ記録が重なると例外', async () => {
    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events: [{ id: 1, payload: {} }], total: 2 }),
    });
    await expect(fetchShadowRecords('http://x', 7, fetchFn)).rejects.toThrow(
      /changed while reading/,
    );
  });

  test('adversarial_review の記録 id を指紋で対応づける', async () => {
    const { fetchFn } = timeline([
      { eventType: 'adversarial_review', payload: { taskId: 7, diffFingerprint: 'fp1' } },
      { eventType: 'adversarial_review', payload: { taskId: 9, diffFingerprint: 'fp9' } },
    ]);
    const { byFingerprint } = await fetchJuryRunIds('http://x', 7, fetchFn);
    expect([...byFingerprint]).toEqual([['fp1', 1]]);
  });
});

describe('parseArgs / main', () => {
  test('引数なしと非整数で例外', () => {
    expect(() => parseArgs([])).toThrow();
    expect(() => parseArgs(['abc'])).toThrow();
    expect(() => parseArgs(['1.5'])).toThrow();
    expect(() => parseArgs(['0'])).toThrow();
    expect(() => parseArgs(['7', '--base-url'])).toThrow();
    expect(parseArgs(['7'])).toEqual({ taskId: 7, baseUrl: 'http://127.0.0.1:3001' });
    expect(parseArgs(['7', '--base-url', 'http://h:1'])).toEqual({
      taskId: 7,
      baseUrl: 'http://h:1',
    });
  });

  test('main が差し替えの取得から 2 周回 3 席の表を標準出力に出す', async () => {
    const { fetchFn } = timeline([
      ...shadowEvents(twoRounds()),
      { eventType: 'adversarial_review', payload: { taskId: 7, diffFingerprint: 'fp2' } },
    ]);
    let out = '';
    await main(['7'], fetchFn, (s) => {
      out += s;
    });
    expect(out).toContain('## 周回 1');
    expect(out).toContain('## 周回 2');
    expect(out).toContain('logic broke');
    expect(out).toContain('swallowed error');
    expect(out).toContain('juryRunId: 7');
  });

  test('main は壊れた配列要素があっても正常な記録を出し件数を注記する', async () => {
    const { fetchFn } = timeline(
      shadowEvents([
        seatPayload({ rows: [issue('AC1', 'visible issue')] }),
        seatPayload({ seat: 'tests', rows: [null] }),
      ]),
    );
    let out = '';
    await main(['7'], fetchFn, (s) => {
      out += s;
    });
    expect(out).toContain('visible issue');
    expect(out).toContain('読めない記録: 1 件');
  });

  test('main は記録 0 件でも記録なしを出して終わる', async () => {
    const { fetchFn } = timeline([]);
    let out = '';
    await main(['7'], fetchFn, (s) => {
      out += s;
    });
    expect(out).toContain('記録なし');
  });

  test('main は影の記録の取得失敗で例外、照合の失敗なら表を出して注記する', async () => {
    const boom: FetchLike = async () => {
      throw new Error('timeout');
    };
    await expect(main(['7'], boom, () => {})).rejects.toThrow('timeout');
    const { fetchFn } = timeline(shadowEvents([seatPayload()]));
    const mixed: FetchLike = async (url) => {
      if (url.includes('adversarial_review')) throw new Error('lookup down');
      return fetchFn(url);
    };
    let out = '';
    await main(['7'], mixed, (s) => {
      out += s;
    });
    expect(out).toContain('## 周回 1');
    expect(out).toContain('juryRunId: null');
    expect(out).toContain('lookup down');
  });

  test('main は取得が不完全なら例外', async () => {
    const fetchFn: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events: [], total: 1 }),
    });
    await expect(main(['7'], fetchFn, () => {})).rejects.toThrow();
  });
});

describe('登録簿', () => {
  test('check-unlisted-tests が新テストを未登録として報告しない', () => {
    const report = findUnlistedTests(loadUnlistedInput(resolve(import.meta.dir, '../..')));
    expect(report.unlisted.filter((line) => line.includes('viewpoint-shadow-report'))).toEqual([]);
  });
});
