import { describe, expect, it } from 'vitest';
import { isSelfVerificationPassedOnCurrentCode } from './implementation-done';
import type { ImplementationVerification } from './implementation-summary.types';

const passed: ImplementationVerification = {
  runId: 'r',
  status: 'completed',
  ok: true,
  unverifiable: false,
  finishedAt: '2026-11-29T03:00:00.000Z',
  stale: false,
  checkCounts: { passed: 3, failed: 0, unknown: 0 },
  testPassed: 10,
  testFailed: 0,
  tests: [],
  checks: [],
};

describe('isSelfVerificationPassedOnCurrentCode', () => {
  it('is true for a completed, passing run on the current HEAD', () => {
    expect(isSelfVerificationPassedOnCurrentCode(passed)).toBe(true);
  });

  it('is false when the code changed after the run', () => {
    expect(isSelfVerificationPassedOnCurrentCode({ ...passed, stale: true })).toBe(false);
  });

  it('is false when freshness is unknown', () => {
    expect(isSelfVerificationPassedOnCurrentCode({ ...passed, stale: null })).toBe(false);
  });

  it('is false for a failing, running, or unverifiable run, and for no run', () => {
    expect(isSelfVerificationPassedOnCurrentCode({ ...passed, ok: false })).toBe(false);
    expect(isSelfVerificationPassedOnCurrentCode({ ...passed, status: 'running', ok: null })).toBe(
      false,
    );
    expect(isSelfVerificationPassedOnCurrentCode({ ...passed, unverifiable: true })).toBe(false);
    expect(isSelfVerificationPassedOnCurrentCode(null)).toBe(false);
  });
});
