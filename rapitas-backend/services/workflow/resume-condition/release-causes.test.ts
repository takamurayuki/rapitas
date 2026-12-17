/**
 * resume-condition/release-causes.test
 *
 * Table test: every approvable reason has a defined mapping to the causes it resumes.
 */
import { describe, test, expect } from 'bun:test';
import { RESUMABLE_REASONS } from './types';
import { decideResumeStage } from '../blocked-retry-resume-stage';
import { RELEASE_BLOCK_CAUSES, isReleasedBlockCause } from './release-causes';

const TABLE: Array<{
  reason: (typeof RESUMABLE_REASONS)[number];
  cause: string;
  resumes: boolean;
}> = [
  { reason: 'verify_no_convergence', cause: 'verify_repair_non_convergence', resumes: true },
  { reason: 'pr_recovery_exhausted', cause: 'verify_pr_not_created', resumes: true },
  { reason: 'verify_repair_exhausted', cause: 'verify_repair_lifetime_exceeded', resumes: true },
  { reason: 'retry_cap_exhausted', cause: 'verify_repair_non_convergence', resumes: false },
  { reason: 'verify_no_convergence', cause: 'verify_pr_not_created', resumes: false },
  { reason: 'verify_no_convergence', cause: 'auto_run_stop_revert', resumes: false },
];

describe('RELEASE_BLOCK_CAUSES', () => {
  test('keys match RESUMABLE_REASONS exactly', () => {
    expect(Object.keys(RELEASE_BLOCK_CAUSES).sort()).toEqual([...RESUMABLE_REASONS].sort());
  });

  test('retry_cap_exhausted adds no cause', () => {
    expect(RELEASE_BLOCK_CAUSES.retry_cap_exhausted).toEqual([]);
  });

  for (const row of TABLE) {
    test(`${row.reason} + ${row.cause} -> ${row.resumes ? 'resumes' : 'stays blocked'}`, () => {
      expect(isReleasedBlockCause(row.cause, [row.reason])).toBe(row.resumes);
    });
  }
});

describe('isReleasedBlockCause', () => {
  test('null cause is never released', () => {
    expect(isReleasedBlockCause(null, ['verify_no_convergence'])).toBe(false);
  });
  test('empty releases', () => {
    expect(isReleasedBlockCause('verify_repair_non_convergence', [])).toBe(false);
    expect(isReleasedBlockCause('verify_repair_non_convergence')).toBe(false);
  });
});

describe('approved reason -> resume stage', () => {
  for (const reason of RESUMABLE_REASONS) {
    const [cause] = RELEASE_BLOCK_CAUSES[reason];
    test(`${reason}: ${cause ?? 'no cause'} resumes with a decided stage when work is in progress`, () => {
      if (!cause) return expect(isReleasedBlockCause('x', [reason])).toBe(false);
      expect(isReleasedBlockCause(cause, [reason])).toBe(true);
      const decision = decideResumeStage({
        stage: 'in_progress',
        stageSource: 'blocked_transition',
        dirExists: true,
        hasPr: false,
        prState: null,
        unpushedCommits: 0,
        blockedCause: cause,
      });
      expect(decision.kind).toBe('keep_stage');
    });
  }
});
