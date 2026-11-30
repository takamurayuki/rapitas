/**
 * plan-metrics.test
 *
 * The size measures of one plan.md version (task 1613): declared files,
 * checklist items, subsystems and the estimated changed lines.
 */
import { describe, expect, test } from 'bun:test';
import { measurePlanVersionMetrics, parseEstimatedChangedLines } from './plan-metrics';

const plan = (filesHeading: string, files: string[], checklist: string[] = []) =>
  [
    '# 実装計画',
    '',
    `## ${filesHeading}`,
    '',
    ...files.map((f) => `- \`${f}\``),
    '',
    '## 実装チェックリスト',
    '',
    ...checklist.map((c) => `- [ ] ${c}`),
    '',
  ].join('\n');

describe('measurePlanVersionMetrics', () => {
  test('counts files under either heading word', () => {
    const files = ['rapitas-backend/services/workflow/a.ts', 'rapitas-backend/routes/x/b.ts'];
    for (const heading of ['変更予定ファイル', '変更ファイル']) {
      const m = measurePlanVersionMetrics(plan(heading, files, ['一', '二', '三']));
      expect(m.declaredFileCount).toBe(2);
      expect(m.checklistItemCount).toBe(3);
    }
  });

  test('excludes directories and de-duplicates paths', () => {
    const m = measurePlanVersionMetrics(
      plan('変更予定ファイル', [
        'rapitas-backend/services/workflow/',
        'rapitas-backend/services/workflow/a.ts',
        './rapitas-backend/services/workflow/a.ts',
      ]),
    );
    expect(m.declaredFileCount).toBe(1);
  });

  test('a plan declaring nothing measures zero everywhere', () => {
    const m = measurePlanVersionMetrics('# 実装計画\n\n本文だけ\n');
    expect(m).toEqual({
      declaredFileCount: 0,
      checklistItemCount: 0,
      subsystemCount: 0,
      subsystems: [],
      estimatedChangedLines: null,
    });
  });

  test('a directory-only declaration counts zero files', () => {
    const m = measurePlanVersionMetrics(plan('変更予定ファイル', ['rapitas-backend/services/']));
    expect(m.declaredFileCount).toBe(0);
    expect(m.subsystemCount).toBe(0);
  });

  test('tests and docs are files but not subsystems', () => {
    const m = measurePlanVersionMetrics(
      plan('変更予定ファイル', [
        'rapitas-backend/services/workflow/a.ts',
        'rapitas-backend/services/workflow/a.test.ts',
        'docs/design/x.md',
      ]),
    );
    expect(m.declaredFileCount).toBe(3);
    expect(m.subsystems).toEqual(['rapitas-backend/services/workflow']);
  });

  test('workflow and reporting services are two groups of work', () => {
    const m = measurePlanVersionMetrics(
      plan('変更予定ファイル', [
        'rapitas-backend/services/workflow/a.ts',
        'rapitas-backend/services/workflow/sub/b.ts',
        'rapitas-backend/services/reporting/c.ts',
      ]),
    );
    expect(m.subsystemCount).toBe(2);
    expect(m.subsystems).toEqual([
      'rapitas-backend/services/reporting',
      'rapitas-backend/services/workflow',
    ]);
  });
});

describe('parseEstimatedChangedLines', () => {
  test('reads a Japanese estimate with 約 and a thousands comma', () => {
    expect(parseEstimatedChangedLines('変更行数の見積もり: 約1,200行')).toBe(1200);
  });

  test('reads the other Japanese labels', () => {
    expect(parseEstimatedChangedLines('| 推定変更行数 | 300 |')).toBe(300);
    expect(parseEstimatedChangedLines('変更行数 ~45')).toBe(45);
  });

  test('reads an English estimate', () => {
    expect(parseEstimatedChangedLines('estimated lines changed: 80')).toBe(80);
    expect(parseEstimatedChangedLines('Estimated changed lines: 15')).toBe(15);
  });

  test('zero is a stated estimate, not a missing one', () => {
    expect(parseEstimatedChangedLines('変更行数: 0')).toBe(0);
  });

  test('null when the plan states no estimate', () => {
    expect(parseEstimatedChangedLines('# 実装計画\n\n変更予定ファイルは8件')).toBeNull();
  });
});
