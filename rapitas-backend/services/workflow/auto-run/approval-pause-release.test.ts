/**
 * approval-pause-release tests
 *
 * The decision is pure, so these tests exercise the predicate directly rather
 * than standing up a scheduler: what must never regress is WHICH approval
 * pauses may be released, and that none of them writes an automatic
 * selection exclusion any more (task 1736).
 */
import { describe, it, expect } from 'bun:test';
import {
  decideApprovalPauseRelease,
  APPROVAL_PAUSE_RELEASE_CAUSE,
  type ApprovalPauseFacts,
} from './approval-pause-release';

const base: ApprovalPauseFacts = {
  pauseStatus: 'paused_approval',
  planApproved: false,
  autoRunExcluded: false,
  forbiddenChangeHeld: false,
  manualRejectionHeld: false,
  planCreated: true,
  inFlight: false,
};

describe('decideApprovalPauseRelease', () => {
  it('cancels (does not park) a pause whose task the operator excluded from selection', () => {
    // Measured 2026-10-15: PATCH /tasks/1259 {autoRunExcluded:true} left the
    // theme paused on 1259, because nothing in the paused-theme path read the flag.
    expect(decideApprovalPauseRelease({ ...base, autoRunExcluded: true })).toEqual({
      reason: 'operator_excluded',
      park: false,
    });
  });

  it.each([
    ['forbidden schema change', { forbiddenChangeHeld: true }, 'forbidden_change_hold'],
    ['manual rejection', { manualRejectionHeld: true }, 'plan_rejected'],
    ['manual-approval setting', {}, 'approval_wait'],
    ['replan limit / protected path', {}, 'approval_wait'],
  ] as const)('parks the item for a %s and frees the slot', (_label, over, reason) => {
    const d = decideApprovalPauseRelease({ ...base, ...over });
    expect(d).toEqual({ reason, park: true });
    // Task 1736: no automatic exclusion — approval must return the task to selection.
    expect(d).not.toHaveProperty('excludeFromAutoRun');
  });

  // The existing resume path owns an approved plan; a plan that left plan_created or an
  // in-flight agent (whose item must not be rewritten) keeps the pause.
  it.each([
    ['the plan is already approved', { planApproved: true, forbiddenChangeHeld: true }],
    ['the task left plan_created', { planCreated: false }],
    ['an agent is in flight', { inFlight: true }],
  ] as const)('keeps the pause when %s', (_label, over) => {
    expect(decideApprovalPauseRelease({ ...base, ...over })).toBeNull();
  });

  it('never releases a user-initiated pause', () => {
    // task 883: an explicit user pause must not be silently overridden.
    expect(
      decideApprovalPauseRelease({
        ...base,
        pauseStatus: 'paused_user',
        autoRunExcluded: true,
        forbiddenChangeHeld: true,
      }),
    ).toBeNull();
  });

  it('never releases the reason-unknown legacy pause', () => {
    expect(
      decideApprovalPauseRelease({ ...base, pauseStatus: 'paused', forbiddenChangeHeld: true }),
    ).toBeNull();
  });

  it('prefers the operator exclusion when both reasons apply', () => {
    const d = decideApprovalPauseRelease({
      ...base,
      autoRunExcluded: true,
      forbiddenChangeHeld: true,
    });
    expect(d).toEqual({ reason: 'operator_excluded', park: false });
  });

  it('exposes a stable transition cause', () => {
    expect(APPROVAL_PAUSE_RELEASE_CAUSE).toBe('approval_pause_released');
  });
});
