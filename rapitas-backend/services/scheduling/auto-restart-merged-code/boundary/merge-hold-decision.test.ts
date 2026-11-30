/**
 * merge-hold-decision.test
 *
 * The pure gate order around the auto-merge hold ceiling (task 1662).
 */
import { describe, test, expect } from 'bun:test';
import { decideBoundaryRestart } from '../boundary-policy';

const MINUTE = 60 * 1000;
const LIMIT = 5 * MINUTE;

const input = {
  aheadCount: 1,
  isShuttingDown: false,
  activeExecutions: 0,
  runningExecutions: 0,
  queueDepth: 0,
  auxChildren: 0,
  isMerging: true,
  msSinceLastRestart: null,
  minRestartIntervalMs: 60 * MINUTE,
  msSinceLastUiActivity: null,
  uiQuietMs: 3 * MINUTE,
  deferCount: 0,
  maxDeferrals: 5,
  mergeHoldMaxMs: LIMIT,
};

describe('decideBoundaryRestart with a merge hold', () => {
  test('waits just before the ceiling and restarts at it', () => {
    expect(decideBoundaryRestart({ ...input, mergeHeldMs: LIMIT - 1 })).toMatchObject({
      action: 'wait',
      reason: 'auto-merge-in-progress',
    });
    expect(decideBoundaryRestart({ ...input, mergeHeldMs: LIMIT })).toMatchObject({
      action: 'restart',
      reason: 'merge-hold-forced',
    });
  });

  test('running work and the rate limit outrank the ceiling', () => {
    const held = { ...input, mergeHeldMs: LIMIT * 2 };
    expect(decideBoundaryRestart({ ...held, activeExecutions: 1 }).action).toBe('wait');
    expect(decideBoundaryRestart({ ...held, runningExecutions: 1 }).action).toBe('wait');
    expect(decideBoundaryRestart({ ...held, auxChildren: 1 }).action).toBe('wait');
    expect(decideBoundaryRestart({ ...held, msSinceLastRestart: 0 }).reason).toBe('rate-limited');
  });

  test('without a measured hold or a ceiling the merge keeps blocking', () => {
    expect(decideBoundaryRestart(input).action).toBe('wait');
    expect(
      decideBoundaryRestart({ ...input, mergeHeldMs: LIMIT, mergeHoldMaxMs: undefined }).action,
    ).toBe('wait');
  });

  test('a UI forced restart keeps its own reason', () => {
    const forced = { ...input, mergeHeldMs: LIMIT, msSinceLastUiActivity: 0, deferCount: 5 };
    expect(decideBoundaryRestart(forced).reason).toBe('ui-active-forced');
  });
});
