/**
 * rejection-weekly テスト
 *
 * 受入条件2: 週の境界、差し戻し2行の対の除去、件数の照合。
 */
import { describe, expect, it } from 'bun:test';
import { buildWeekly, collectRejections, reconcile } from './rejection-weekly';

const AS_OF = new Date('2026-12-05T00:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number, ms = 0) =>
  new Date(AS_OF.getTime() - daysAgo * DAY + ms).toISOString();

let nextId = 1;
const row = (cause: string, metadata: unknown, createdAt: string, taskId = 1) => ({
  id: nextId++,
  taskId,
  cause,
  metadata,
  createdAt,
});

const weekly = (rows: ReturnType<typeof row>[]) =>
  buildWeekly(collectRejections(rows, AS_OF), AS_OF);

describe('buildWeekly', () => {
  it('56日の窓を8週に分け、基準時刻以降と窓の外は数えない', () => {
    const result = weekly([
      row('ci_repair', {}, at(56)),
      row('ci_repair', {}, at(56, -1)),
      row('ci_repair', {}, at(49)),
      row('ci_repair', {}, at(0, -1)),
      row('ci_repair', {}, at(0)),
    ]);
    expect(result.weeks).toHaveLength(8);
    expect(result.counts.ci_failure).toEqual([1, 1, 0, 0, 0, 0, 0, 1]);
    expect([result.targetCount, result.excludedCount, result.total]).toEqual([3, 0, 3]);
  });

  it('verify_repair と adversarial_review_failed の対は1件にし、除いた件数を出す', () => {
    const result = weekly([
      row('verify_repair', { reason: '差分レビュー不合格: 戻り値が誤り' }, at(3)),
      row('adversarial_review_failed', { reasons: ['戻り値が誤り'] }, at(3, 1000)),
    ]);
    expect([result.targetCount, result.excludedCount, result.total]).toEqual([2, 1, 1]);
  });

  it('受け入れ保留の対は差分レビューの行を残す', () => {
    const collected = collectRejections(
      [
        row('verify_repair', { reason: '受け入れた指摘' }, at(3)),
        row(
          'adversarial_review_failed',
          { source: 'review_hold_accept', reasons: ['受け入れた指摘'] },
          at(3),
        ),
      ],
      AS_OF,
    );
    expect(collected.kept.map((r) => r.cause)).toEqual(['adversarial_review_failed']);
  });

  it('停止の印を持つ差し戻しの行は1件', () => {
    const result = weekly([row('verify_repair', { reason: 'x', taskStatusTo: 'blocked' }, at(1))]);
    expect(result.total).toBe(1);
  });

  it('壊れた metadata の行も対象行に残す', () => {
    const result = weekly([row('verify_repair', '{broken', at(1))]);
    expect([result.targetCount, result.total]).toEqual([1, 1]);
    expect(result.otherByCause).toEqual([{ cause: 'verify_repair', count: 1, samples: [] }]);
  });

  it('その他の代表文は cause ごとに3件まで', () => {
    const result = weekly(
      [1, 2, 3, 4].map((n) => row('verify_repair', { reason: `謎の理由${n}` }, at(n))),
    );
    expect(result.otherByCause[0]!.count).toBe(4);
    expect(result.otherByCause[0]!.samples).toHaveLength(3);
  });

  it('最古の対象行は窓の外も含む。記録が無ければ null', () => {
    const old = at(100);
    const collected = collectRejections([row('ci_repair', {}, old)], AS_OF);
    expect(collected.firstRecordAt?.toISOString()).toBe(old);
    expect(collectRejections([], AS_OF).firstRecordAt).toBeNull();
  });

  it('同じ行が二重に読まれると照合が失敗する', () => {
    const repair = row('verify_repair', { reason: '差分レビュー不合格: 誤り' }, at(2));
    const review = row('adversarial_review_failed', { reasons: ['誤り'] }, at(2));
    expect(() => weekly([repair, review, review])).toThrow('照合');
  });
});

describe('reconcile', () => {
  it('対象行の数から除いた件数を引いた値が合計と違えば例外', () => {
    expect(() => reconcile(5, 1, 4)).not.toThrow();
    expect(() => reconcile(5, 1, 5)).toThrow('照合');
  });
});
