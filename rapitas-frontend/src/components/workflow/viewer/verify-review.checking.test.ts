import { describe, it, expect } from 'vitest';
import ja from '../../../../messages/ja.json';
import en from '../../../../messages/en.json';
import { VERIFY_REVIEW_TONE, effectiveVerifyReview } from './verify-review';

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
  ])('%s names the review and the final checks differently', (_locale, messages) => {
    const m = messages.autoRun.verifyReview;
    expect(m.checking).toBeTruthy();
    expect(m.checkingTooltip).toBeTruthy();
    expect(m.checking).not.toBe(m.pending);
  });
});
