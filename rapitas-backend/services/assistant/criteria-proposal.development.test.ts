/**
 * criteria-proposal.development.test
 *
 * A non-development theme's roadmap step must not be flagged for development-only
 * reasons (no_check_method, no_unchanged_route, goals unspecified).
 */
import { describe, expect, test } from 'bun:test';
import { proposeCriteria } from './criteria-proposal';
import { specFieldLabel } from '../intake/spec-quality-checker';

const input = {
  title: '技術の棚卸し',
  description:
    '自分が使える技術を一覧にして、強みと弱みを整理する。次に伸ばす分野を決めるための材料にするので、言語・道具・分野ごとに分けて書く。',
  proposed: ['技術の一覧を作る', '強みと弱みを書き出す', '次に伸ばす分野を決める'],
  constraints: ['週末の2時間で終える'],
};
const GOALS = specFieldLabel('goals');
const codes = (r: ReturnType<typeof proposeCriteria>) =>
  r.items.flatMap((i) => (i.issues ?? []).map((x) => x.code));

describe('proposeCriteria isDevelopment', () => {
  test('未指定と true は従来どおり no_check_method と goals 未指定が出る', () => {
    for (const flag of [{}, { isDevelopment: true }]) {
      const r = proposeCriteria({ ...input, ...flag });
      expect(codes(r)).toContain('no_check_method');
      expect(r.quality.reasons.some((x) => x.includes(GOALS))).toBe(true);
    }
  });

  test('false では no_check_method と goals の理由が出ない', () => {
    const r = proposeCriteria({ ...input, isDevelopment: false });
    expect(codes(r)).not.toContain('no_check_method');
    expect(r.quality.reasons.some((x) => x.includes(GOALS))).toBe(false);
  });

  test('false では報告型の題でも no_unchanged_route が出ない', () => {
    const base = { title: '現状を調査して報告する', proposed: ['調査結果をまとめる'] };
    expect(proposeCriteria({ ...base }).quality.specIssues.map((i) => i.code)).toContain(
      'no_unchanged_route',
    );
    expect(
      proposeCriteria({ ...base, isDevelopment: false }).quality.specIssues.map((i) => i.code),
    ).not.toContain('no_unchanged_route');
  });

  test('非開発は素点60を100点に換算する', () => {
    const dev = proposeCriteria({ ...input });
    const non = proposeCriteria({ ...input, isDevelopment: false });
    expect(non.quality.score).toBe(Math.round((dev.quality.score / 60) * 100));
    expect(non.quality.score).toBe(100);
    expect(non.quality.isAdequate).toBe(true);
  });

  test('非開発でも制約の欠けは減点として残る', () => {
    const non = proposeCriteria({ ...input, constraints: undefined, isDevelopment: false });
    expect(non.quality.score).toBe(83);
  });

  test('非開発でも曖昧語の指摘は残る', () => {
    const r = proposeCriteria({ ...input, proposed: ['適切に整理する'], isDevelopment: false });
    expect(r.quality.vagueCount).toBeGreaterThan(0);
  });
});
