/**
 * concern-task-spec-fallback.test
 *
 * Every machine-filed concern becomes a task that already has goals,
 * constraints and completion criteria, so the intake gate has nothing to ask.
 */
import { describe, expect, test } from 'bun:test';
import { specForConcernSource } from './concern-task-spec';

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
