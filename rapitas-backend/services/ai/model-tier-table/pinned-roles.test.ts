/**
 * pinned-roles.test
 *
 * The three roles that used to hard-code a modelId (aggregator, weekly review,
 * prompt comparison) take the newest row of their family from the effective
 * table, and fall back to the shipped value when the family is missing.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const warn = mock((_fields: Record<string, unknown>, _message?: string) => {});
const logger = { info: () => {}, error: () => {}, warn, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

// NOTE: dynamic imports — static imports are hoisted above mock.module and would bind the real logger.
const { MODEL_OVERRIDES_FILE, setModelOverridesDirForTest, writeModelOverrides } =
  await import('./model-overrides-store');
const { MODEL_TIER_TABLE } = await import('./tier-table-data');
const { PINNED_FALLBACKS, getAggregatorModel, getComparisonModel, getWeeklyReviewModel } =
  await import('./pinned-roles');
import type { ModelTierEntry } from './tier-table-types';

const row = (modelId: string, family: string): ModelTierEntry => {
  const base = MODEL_TIER_TABLE.find((e) => e.modelId === `claude-${family}-5-5`)!;
  return { ...base, modelId, aliases: [], unverified: ['料金', '段'] };
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pinned-roles-'));
  setModelOverridesDirForTest(dir);
  warn.mockClear();
});
afterEach(() => {
  setModelOverridesDirForTest(null);
  rmSync(dir, { recursive: true, force: true });
});

describe('出荷時の既定だけのとき', () => {
  test('sonnet・haiku の最新版は出荷時の一覧の行になる', () => {
    expect(getAggregatorModel()).toBe('claude-sonnet-5-5');
    expect(getComparisonModel()).toBe('claude-sonnet-5-5');
    expect(getWeeklyReviewModel()).toBe('claude-haiku-5-5');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('上書きの一覧があるとき', () => {
  test('sonnet の新版は集約役と比較実行に、haiku の新版は週次レビューに届く', () => {
    writeModelOverrides([row('claude-sonnet-5-6', 'sonnet'), row('claude-haiku-5-6', 'haiku')]);
    expect(getAggregatorModel()).toBe('claude-sonnet-5-6');
    expect(getComparisonModel()).toBe('claude-sonnet-5-6');
    expect(getWeeklyReviewModel()).toBe('claude-haiku-5-6');
  });

  test('今より古い版が上書きにあっても最新版のまま', () => {
    writeModelOverrides([row('claude-sonnet-5-4', 'sonnet')]);
    expect(getAggregatorModel()).toBe('claude-sonnet-5-5');
  });

  test('壊れた JSON でも出荷時の既定で動く', () => {
    writeFileSync(join(dir, MODEL_OVERRIDES_FILE), '{ broken');
    expect(getAggregatorModel()).toBe('claude-sonnet-5-5');
    expect(getWeeklyReviewModel()).toBe('claude-haiku-5-5');
  });
});

describe('一覧にその系統が無いとき（退避）', () => {
  test('出荷時の同じ値へ戻し、警告を 1 行ずつ出す', () => {
    // 系統を無くすため、現行行をすべて deprecated にした上書きを置く
    writeModelOverrides(
      MODEL_TIER_TABLE.filter((e) => e.vendor === 'anthropic').map((e) => ({
        ...e,
        status: 'deprecated' as const,
      })),
    );
    expect(getAggregatorModel()).toBe(PINNED_FALLBACKS.aggregator);
    expect(getWeeklyReviewModel()).toBe(PINNED_FALLBACKS.weeklyReview);
    expect(getComparisonModel()).toBe(PINNED_FALLBACKS.comparison);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
