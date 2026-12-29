/**
 * model-family.test
 *
 * Case table for reading vendor / family / version off a model id's shape.
 */
import { describe, test, expect } from 'bun:test';
import { compareVersions, latestOfFamily, parseModelId } from './model-family';
import { MODEL_TIER_TABLE } from './tier-table-data';

describe('parseModelId', () => {
  test.each([
    ['claude-sonnet-5-6', { vendor: 'anthropic', family: 'sonnet', version: [5, 6] }],
    ['gpt-6.1-sol', { vendor: 'openai', family: 'sol', version: [6, 1] }],
    ['gemini-4-argon', { vendor: 'google', family: 'argon', version: [4] }],
  ])('%s の系統と版を取り出す', (id, expected) => {
    expect(parseModelId(id)).toEqual(expected as never);
  });

  test('接頭辞と大文字を正規化する', () => {
    expect(parseModelId('models/Gemini-4-Argon')).toEqual({
      vendor: 'google',
      family: 'argon',
      version: [4],
    });
    expect(parseModelId('anthropic.CLAUDE-opus-5-6')?.family).toBe('opus');
  });

  test.each(['claude-sonnet-5-20260101', 'claude-opus-5-20251201'])(
    '日付付きのClaudeモデルID %s は最新版候補にしない',
    (modelId) => {
      expect(parseModelId(modelId)).toBeNull();
    },
  );

  test('形に合わない id は null', () => {
    for (const id of [
      'my-local-model',
      'claude-haiku-4-5-20251001',
      'claude-sonnet-5',
      'gemini-4-flash-20260101',
      'gpt-6-sol-20260101',
      '',
      null,
    ]) {
      expect(parseModelId(id)).toBeNull();
    }
  });

  test('flash と flash-lite は別系統', () => {
    expect(parseModelId('gemini-3.8-flash')?.family).toBe('flash');
    expect(parseModelId('gemini-3.5-flash-lite')?.family).toBe('flash-lite');
  });
});

describe('compareVersions', () => {
  test('版は数値の組で比べる', () => {
    expect(compareVersions([5, 10], [5, 6])).toBeGreaterThan(0);
    expect(compareVersions([5, 6], [5, 10])).toBeLessThan(0);
  });

  test('同じ版と古い版は新しくない', () => {
    expect(compareVersions([5, 6], [5, 6])).toBe(0);
    expect(compareVersions([5, 4], [5, 6])).toBeLessThanOrEqual(0);
    expect(compareVersions([4], [4, 0])).toBe(0);
  });
});

describe('latestOfFamily', () => {
  test('同じ系統の current で最大の版を返す', () => {
    const sonnet = MODEL_TIER_TABLE.find((e) => e.modelId === 'claude-sonnet-5-5')!;
    const newer = { ...sonnet, modelId: 'claude-sonnet-5-10' };
    const older = { ...sonnet, modelId: 'claude-sonnet-5-6' };
    expect(latestOfFamily([sonnet, newer, older], 'anthropic', 'sonnet')?.modelId).toBe(
      'claude-sonnet-5-10',
    );
  });

  test('deprecated は数えず、系統が無ければ null', () => {
    const sonnet = MODEL_TIER_TABLE.find((e) => e.modelId === 'claude-sonnet-5-5')!;
    const dep = { ...sonnet, modelId: 'claude-sonnet-5-9', status: 'deprecated' as const };
    expect(latestOfFamily([sonnet, dep], 'anthropic', 'sonnet')?.modelId).toBe('claude-sonnet-5-5');
    expect(latestOfFamily([sonnet], 'anthropic', 'mythos')).toBeNull();
    expect(latestOfFamily([], 'anthropic', 'sonnet')).toBeNull();
  });
});
