/**
 * concern-task-spec-fallback.test
 *
 * Every machine-filed concern becomes a task that already has goals,
 * constraints and completion criteria, so the intake gate has nothing to ask.
 */
import { describe, expect, test } from 'bun:test';
import { specForConcernSource } from './concern-task-spec';
import { missingRequiredSpec } from '../task/task-spec-requirements';
import { checkSpecQuality } from '../intake/spec-quality-checker';

const filled = (source: string) => {
  const spec = specForConcernSource(source);
  expect(spec).not.toBeNull();
  expect(spec!.goals.length).toBeGreaterThan(0);
  expect(spec!.constraints.length).toBeGreaterThan(0);
  expect(spec!.acceptanceCriteria.length).toBeGreaterThan(0);
  return spec!;
};

describe('specForConcernSource — sources that had no template', () => {
  // Task 1917 (2026-12-15): a [CI赤] task had no criteria; the timeout adopted the
  // intake answer into goals only and the required-spec question then waited for a person.
  test.each([
    'ci_watch',
    'verification-triage',
    'agent',
    'adversarial_review_follow_up',
    'vuln_scan',
    'unknown',
  ])('%s gets goals, constraints and criteria', (source) => {
    filled(source);
  });

  test('a failing-test concern may not be closed by deleting or skipping the test', () => {
    for (const source of ['ci_watch', 'verification-triage']) {
      const text = filled(source).constraints.join('\n');
      expect(text).toContain('skip');
      expect(filled(source).acceptanceCriteria.join('\n')).toContain('単体で実行');
    }
  });

  // The backlog holds findings about code that has since changed (1906, 1909, 1910).
  test('every fallback lets the task end as 修正不要 with its reason', () => {
    for (const source of ['ci_watch', 'verification-triage', 'agent', 'unknown']) {
      expect(filled(source).acceptanceCriteria.join('\n')).toContain('## 結論: 修正不要');
    }
  });

  test('no criterion asks for a whole directory or suite to be run', () => {
    for (const source of ['ci_watch', 'verification-triage', 'agent']) {
      expect(filled(source).acceptanceCriteria.join('\n')).toContain('スイート全体は実行しない');
    }
  });

  test('a concern a person filed, or one with no origin, still gets none', () => {
    expect(specForConcernSource('user')).toBeNull();
    expect(specForConcernSource(null)).toBeNull();
    expect(specForConcernSource(undefined)).toBeNull();
    expect(specForConcernSource('')).toBeNull();
  });

  test('the existing templates are not replaced by the fallback', () => {
    expect(specForConcernSource('log_health')!.acceptanceCriteria.join('\n')).toContain('正規化後');
  });
});

const FAILING = ['ci_watch', 'verification-triage'];
const criteriaOf = (source: string, location?: string | null) =>
  (specForConcernSource(source, location)?.acceptanceCriteria ?? []).join('\n');

describe('failing-test concerns — path in the completion criteria', () => {
  test.each(FAILING)('%s: a test file location becomes a backticked criterion', (source) => {
    const text = criteriaOf(source, 'foo/bar.test.ts:42');
    expect(text).toContain('`foo/bar.test.ts` が通る');
  });

  test('no path criterion when location is empty', () => {
    for (const loc of [null, undefined, '', '   ']) {
      expect(criteriaOf('ci_watch', loc)).not.toContain('` が通る');
    }
  });

  test('no path criterion for a non-test location', () => {
    expect(criteriaOf('ci_watch', 'CI / test')).not.toContain('` が通る');
    expect(criteriaOf('ci_watch', 'services/foo.ts:3')).not.toContain('` が通る');
  });

  test('strips the line and column from the path', () => {
    expect(criteriaOf('ci_watch', 'a/b.test.ts:42:7')).toContain('`a/b.test.ts` が通る');
  });

  test('caps the listed paths at five', () => {
    const loc = Array.from({ length: 8 }, (_, i) => `t/f${i}.test.ts:1`).join(', ');
    const text = criteriaOf('ci_watch', loc);
    expect(text).toContain('`t/f4.test.ts`');
    expect(text).not.toContain('`t/f5.test.ts`');
  });

  test('accepts a backslash path', () => {
    expect(criteriaOf('verification-triage', 'a\\b.test.ts:9')).toContain('`a\\b.test.ts`');
  });

  test('other origins ignore the location', () => {
    expect(criteriaOf('agent', 'foo/bar.test.ts:42')).not.toContain('` が通る');
  });

  test('a concern a person filed still gets none', () => {
    expect(specForConcernSource('user', 'foo/bar.test.ts:1')).toBeNull();
  });

  test('the weakening ban lists skip, exclusion, expectation removal and timeout extension', () => {
    const text = filled('ci_watch').constraints.join('\n');
    for (const word of ['skip', '除外', '期待値の削除', '上限時間の延長だけ']) {
      expect(text).toContain(word);
    }
  });

  // The verifier judges acceptanceCriteria, so the ban in constraints alone is not enough.
  // One element must carry every word: spread across criteria it would not be one rule.
  test.each(
    FAILING.flatMap((source) =>
      ['foo/bar.test.ts:42', null, '', '   '].map((loc) => [source, loc] as const),
    ),
  )(
    '%s: the completion criteria forbid passing by weakening the test (location %p)',
    (source, location) => {
      const bans = specForConcernSource(source, location)!.acceptanceCriteria.filter((c) =>
        c.includes('テストを弱めて通さない'),
      );
      expect(bans).toHaveLength(1);
      for (const word of [
        'skip',
        '除外',
        '期待値の削除',
        '上限時間の延長だけ',
        'テスト側が古い場合だけ',
      ]) {
        expect(bans[0]).toContain(word);
      }
    },
  );

  test('the weakening ban is added to failing-test origins only', () => {
    expect(criteriaOf('agent', 'foo/bar.test.ts:42')).not.toContain('テストを弱めて通さない');
  });
});

describe('failing-test concerns — the intake judges find nothing missing', () => {
  test.each([['foo/bar.test.ts:42'], [null]])('location %p', (location) => {
    const spec = specForConcernSource('ci_watch', location)!;
    const stored = {
      goals: JSON.stringify(spec.goals),
      constraints: JSON.stringify(spec.constraints),
      acceptanceCriteria: JSON.stringify(spec.acceptanceCriteria),
    };
    expect(missingRequiredSpec({ ...stored, userAcceptanceChecks: null })).toEqual([]);
    expect(checkSpecQuality({ description: null, ...stored }).isAdequate).toBe(true);
  });
});
