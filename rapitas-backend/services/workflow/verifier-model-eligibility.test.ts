/**
 * verifier-model-eligibility.test
 *
 * The pure "may this model review this executor's work" judgement shared by
 * the after-run eligibility gate and the budget dispatch guard. The reasons
 * must match the after-run gate's wording exactly, since both are shown on a
 * hold.
 */
import { describe, test, expect } from 'bun:test';
import { judgeModelForReview } from './verifier-model-eligibility';
import type { ExecutorRef } from '../ai/model-tier-table/seat-planner';

const premium: ExecutorRef = {
  modelId: 'gpt-6-astra',
  vendor: 'openai',
  tier: 'premium',
  verified: true,
};
const standard: ExecutorRef = {
  modelId: 'claude-sonnet-5-5',
  vendor: 'anthropic',
  tier: 'standard',
  verified: true,
};
const free: ExecutorRef = { modelId: 'llama-local', vendor: null, tier: 'free', verified: true };
const unverified: ExecutorRef = { modelId: null, vendor: null, tier: 'premium', verified: false };

describe('judgeModelForReview', () => {
  test('a standard verifier under a premium executor is below it (the 1568 case)', () => {
    expect(judgeModelForReview('verifier', 'gpt-6.1-sol', premium)).toEqual({
      ok: false,
      kind: 'below_executor',
      reason: 'verifier のモデル gpt-6.1-sol（standard）が実行役 gpt-6-astra（premium）を下回る',
    });
  });

  test('a premium verifier under a premium executor is eligible', () => {
    expect(judgeModelForReview('verifier', 'claude-opus-5-5', premium)).toEqual({
      ok: true,
      tier: 'premium',
    });
  });

  test('a standard verifier under a standard executor is eligible', () => {
    expect(judgeModelForReview('auto_verifier', 'gpt-6.1-sol', standard)).toEqual({
      ok: true,
      tier: 'standard',
    });
  });

  test('an unverified executor counts as premium', () => {
    const verdict = judgeModelForReview('verifier', 'claude-sonnet-5-5', unverified);
    expect(verdict).toMatchObject({ ok: false, kind: 'below_executor' });
    expect(verdict.ok ? '' : verdict.reason).toContain(
      '実行役（実行記録で未確認のため premium とみなす）',
    );
  });

  test('a free executor raises nothing, but the model must still be able to review', () => {
    expect(judgeModelForReview('verifier', 'gpt-6.1-sol', free)).toEqual({
      ok: true,
      tier: 'standard',
    });
  });

  test('an economy model the table does not allow to review is not eligible', () => {
    expect(judgeModelForReview('verifier', 'claude-haiku-5-5', free)).toMatchObject({
      ok: false,
      kind: 'not_review',
    });
  });

  test('a model missing from the table is not eligible', () => {
    expect(judgeModelForReview('verifier', 'mystery-model-9', premium)).toEqual({
      ok: false,
      kind: 'unregistered',
      reason: 'verifier のモデル mystery-model-9 はティア表に登録がなく、レビューに置けない',
    });
  });

  test('a dated snapshot is judged as the row it snapshots', () => {
    expect(judgeModelForReview('verifier', 'claude-opus-5-5-20261101', premium)).toEqual({
      ok: true,
      tier: 'premium',
    });
  });
});
