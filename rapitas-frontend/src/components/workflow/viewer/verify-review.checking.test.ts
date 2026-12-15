import { describe, it, expect } from 'vitest';
import ja from '../../../../messages/ja.json';
import en from '../../../../messages/en.json';
import { VERIFY_REVIEW_TONE, effectiveVerifyReview } from './verify-review';
import { POST_VERIFY_STATES } from '@/types/verify-delivery';

describe('verify review: the checks after a passed diff review', () => {
  it('keeps "checking" while the task is at in_progress', () => {
    expect(effectiveVerifyReview('in_progress', 'checking')).toBe('checking');
    expect(effectiveVerifyReview('plan_approved', 'checking')).toBeNull();
  });

  it('has a tone for every state the backend can send', () => {
    expect(Object.keys(VERIFY_REVIEW_TONE).sort()).toEqual([
      'checking',
      'held',
      'pending',
      'publishing',
      'syncing',
    ]);
  });

  it.each([
    ['ja', ja],
    ['en', en],
  ])('%s all six states have non-empty labels, different from the review word', (_l, messages) => {
    const words = messages.autoRun.postVerify as Record<string, string>;
    for (const state of POST_VERIFY_STATES) {
      expect(words[state]).toBeTruthy();
      expect(words[`${state}Tooltip`]).toBeTruthy();
    }
    expect(words.pr_preparing).not.toBe(messages.autoRun.verifyReview.pending);
  });
});
