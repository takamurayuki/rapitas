/**
 * verify-review-stage tests
 *
 * The display state must say "checking" only between a passed diff review and
 * the end of the post-verify work, and go back to "pending" for a new verify.md.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  clearVerifyReviewDecided,
  markVerifyReviewDecided,
  resetVerifyReviewStage,
  toVerifyReviewDisplay,
} from './verify-review-stage';

beforeEach(() => resetVerifyReviewStage());

describe('toVerifyReviewDisplay', () => {
  test('a pending review that has not been decided stays pending', () => {
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('pending');
  });

  test('a pending gate after the review passed is shown as checking', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('checking');
  });

  test('the decision of one task does not change another task', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(2, 'pending')).toBe('pending');
  });

  test('a new verify.md (cleared decision) is under review again', () => {
    markVerifyReviewDecided(1);
    clearVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'pending')).toBe('pending');
  });

  test('held and null pass through even when a decision is remembered', () => {
    markVerifyReviewDecided(1);
    expect(toVerifyReviewDisplay(1, 'held')).toBe('held');
    expect(toVerifyReviewDisplay(1, null)).toBeNull();
  });
});
