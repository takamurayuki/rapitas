/**
 * failedCheckNamesOf must name only the checks that decide the verdict.
 *
 * 2026-11-29 (1575): a run with ok:true still listed the advisory 'scope'
 * check as failed, and the self-check hand-off blocks on any listed name, so
 * the implementer was held on a check the verifier itself ignores.
 */
import { describe, expect, test } from 'bun:test';
import { failedCheckNamesOf } from './verification-job-record';
import {
  computeOverallOk,
  type VerificationCheck,
} from '../agents/verification/automated-verifier';

function check(name: string, ok: boolean, advisory?: boolean): VerificationCheck {
  return { name, ok, advisory } as VerificationCheck;
}

describe('failedCheckNamesOf', () => {
  test('leaves out the advisory scope and acceptance checks and advisory-marked checks', () => {
    const checks = [
      check('scope', false),
      check('acceptance', false),
      check('attribution-dry-run', false, true),
      check('lint', true),
    ];
    expect(failedCheckNamesOf(checks)).toEqual([]);
  });

  test('still names a failed hard check', () => {
    expect(failedCheckNamesOf([check('scope', false), check('typecheck', false)])).toEqual([
      'typecheck',
    ]);
  });

  test('agrees with the verdict: no names exactly when the overall verdict is ok', () => {
    const cases: VerificationCheck[][] = [
      [check('scope', false)],
      [check('test', false)],
      [check('acceptance', false), check('lint', true)],
      [check('x', false, true), check('lint', false)],
    ];
    for (const c of cases) {
      expect(failedCheckNamesOf(c).length === 0).toBe(computeOverallOk(c));
    }
  });
});
