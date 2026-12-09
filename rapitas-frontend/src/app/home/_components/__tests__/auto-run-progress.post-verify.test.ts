/**
 * auto-run-progress.post-verify.test
 *
 * The strip's check for verification stays once the diff review passed, and the
 * word after it comes from the verify-delivery table.
 */
import { describe, it, expect } from 'vitest';
import { progressFromWorkflowStatus } from '../auto-run-progress.utils';
import { resolvePostVerify } from '@/types/verify-delivery';

const verifyState = (v: ReturnType<typeof progressFromWorkflowStatus>) =>
  v.steps.find((s) => s.key === 'verify')?.state;

describe('progressFromWorkflowStatus after the diff review', () => {
  it.each(['pr_preparing', 'ci_waiting', 'pr_created_manual_merge', 'done_manual_commit'])(
    'check stays after diff review pass (postVerify %s)',
    (postVerify) => {
      const view = progressFromWorkflowStatus('in_progress', 'comprehensive', null, postVerify);
      expect(verifyState(view)).toBe('done');
      expect(view.postVerify).toBe(postVerify);
    },
  );

  it('falls back to pr_preparing when postVerify is null and a later stage runs', () => {
    const view = progressFromWorkflowStatus('in_progress', 'comprehensive', 'publishing', null);
    expect(verifyState(view)).toBe('done');
    expect(view.postVerify).toBe('pr_preparing');
  });

  it('rework resets check to running: send-back ignores a stale postVerify', () => {
    const view = progressFromWorkflowStatus('plan_approved', 'comprehensive', null, 'ci_waiting');
    expect(verifyState(view)).toBe('pending');
    expect(view.postVerify).toBeUndefined();
  });

  it('while the verifier runs (no review, no postVerify) verify is the current step', () => {
    const view = progressFromWorkflowStatus('in_progress', 'comprehensive', null, null);
    expect(verifyState(view)).toBe('current');
    expect(view.postVerify).toBeUndefined();
  });

  it('a held diff review is not past the review', () => {
    const view = progressFromWorkflowStatus('in_progress', 'comprehensive', 'held', 'ci_waiting');
    expect(verifyState(view)).toBe('waiting');
  });
});

describe('the real API shape {state, running}', () => {
  it('keeps the check on and words the state (real API input, no review state)', () => {
    const view = progressFromWorkflowStatus('in_progress', 'comprehensive', null, {
      state: 'ci_waiting',
      running: true,
    });
    expect(verifyState(view)).toBe('done');
    expect(view.postVerify).toBe('ci_waiting');
  });
});

describe('resolvePostVerify', () => {
  it('unknown postVerify falls back to default only when a later step is known', () => {
    expect(resolvePostVerify('mystery', 'checking')).toBe('pr_preparing');
    expect(resolvePostVerify('mystery', null)).toBeNull();
  });
});
