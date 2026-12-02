/**
 * usage-aggregate-section.test
 *
 * Rendering of the daily-report usage section.
 */
import { describe, test, expect } from 'bun:test';
import { aggregateUsage } from './usage-aggregate-core';
import { appendUsageSection, formatUsageSection } from './usage-aggregate-section';
import type { UsageRow } from './usage-aggregate-types';

const NOW = new Date('2026-12-02T12:00:00');
const row: UsageRow = {
  command: 'execute',
  status: 'completed',
  output: null,
  modelName: 'gpt-6-astra',
  startedAt: new Date(NOW.getTime() - 3_600_000),
  completedAt: null,
  executionTimeMs: 120_000,
  tokensUsed: 0,
  inputTokens: 1234,
  outputTokens: 5,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  sessionMode: 'workflow-verifier',
  agentType: null,
};

describe('formatUsageSection', () => {
  test('renders a table row and the window maxima', () => {
    const md = formatUsageSection(aggregateUsage([row], NOW));
    expect(md).toContain('## 使用量（直近7日）');
    expect(md).toContain('| verifier | gpt-6-astra | openai | 1 | 2.0 | 1,234 | 5 | 0 | 0/0 |');
    expect(md).toContain('1時間窓の最大: 1 回');
    expect(md).toContain('5時間窓の最大: 1 回');
  });
  test('null report becomes a one-line note', () => {
    expect(formatUsageSection(null)).toContain('使用量を取得できませんでした');
  });
  test('empty week says so', () => {
    expect(formatUsageSection(aggregateUsage([], NOW))).toContain('対象期間の実行はありません');
  });
  test('caps the table at 20 rows and notes the rest', () => {
    const rows = Array.from({ length: 22 }, (_, i) => ({ ...row, modelName: `gpt-m${i}` }));
    const md = formatUsageSection(aggregateUsage(rows, NOW));
    expect(md).toContain('他 2 行は省略');
  });
});

describe('table cells', () => {
  test.each([
    { value: '', escaped: '' },
    { value: 'gpt\\x', escaped: 'gpt\\\\x' },
    { value: 'gpt\\|x', escaped: 'gpt\\\\\\|x' },
    { value: 'gpt\\\\|x', escaped: 'gpt\\\\\\\\\\|x' },
    { value: '\\|a|b\\', escaped: '\\\\\\|a\\|b\\\\' },
    { value: '通常の名前', escaped: '通常の名前' },
  ])('表の各文字列セルでバックスラッシュと区切り文字を逃がす: %j', ({ value, escaped }) => {
    const report = aggregateUsage([row], NOW);
    report.rows[0] = { ...report.rows[0], role: value, model: value, provider: value };
    const md = formatUsageSection(report);
    expect(md).toContain(`| ${escaped} | ${escaped} | ${escaped} | 1 | 2.0 |`);
    expect(formatUsageSection(report)).toBe(md);
    expect(report.rows[0]).toMatchObject({ role: value, model: value, provider: value });
  });

  test('a pipe in a model name is escaped so the columns stay aligned', () => {
    const md = formatUsageSection(aggregateUsage([{ ...row, modelName: 'gpt|x' }], NOW));
    expect(md).toContain('| gpt\\|x |');
  });
});

describe('appendUsageSection', () => {
  test('keeps the body and appends the section', () => {
    const out = appendUsageSection('BODY', null);
    expect(out.startsWith('BODY\n\n## 使用量')).toBe(true);
  });
});
