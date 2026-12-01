/**
 * incident-signature-detectors.repeat-loop-t1687.test
 *
 * Task 1687 moved `verify_review_admitted` behind the independent diff review:
 * a FAILED round no longer records it, a passed round still records one. The
 * repeat-loop detector forgives that cause per repair bounce, so dropping it
 * from failed rounds may only make a detection vanish within that allowance —
 * never create one. Pins the detector's verdict on the before / after shapes
 * of the same failing rounds. Pure inputs, no mocks.
 */
import { describe, it, expect } from 'bun:test';
import { detectRepeatLoop, type RepeatLoopTransition } from './incident-signature-detectors';

const START = Date.parse('2026-12-01T00:00:00.000Z');
const NOW = START + 50 * 60_000;

/** Builds a window from cause lists, one minute apart, all inside the 60m window. */
function windowOf(rounds: string[][]): RepeatLoopTransition[] {
  let i = 0;
  return rounds.flat().map((cause) => ({
    cause,
    createdAtMs: START + i++ * 60_000,
    actor: cause === 'phase_completed:implementer' ? 'implementer' : 'system',
  }));
}

// A failing round before task 1687: the save itself recorded the admission.
const FAILED_BEFORE = [
  'verify_review_admitted',
  'file_saved:verify',
  'verify_repair',
  'phase_completed:implementer',
];
// The same failing round after task 1687: no admission, the bounce is from in_progress.
const FAILED_AFTER = ['file_saved:verify', 'verify_repair', 'phase_completed:implementer'];
// A passing round after task 1687: saved, then admitted once the review passed.
const PASSED_AFTER = ['file_saved:verify', 'verify_review_admitted'];

const detect = (rounds: string[][], repairBounceMinCount: number) =>
  detectRepeatLoop({
    transitions: windowOf(rounds),
    nowMs: NOW,
    taskStatus: 'plan_approved',
    repairBounceMinCount,
  });

describe('detectRepeatLoop — admission only after a passed review (task 1687)', () => {
  it('three failing rounds trip on verify_repair alike before and after the change', () => {
    const before = detect([FAILED_BEFORE, FAILED_BEFORE, FAILED_BEFORE], 3);
    const after = detect([FAILED_AFTER, FAILED_AFTER, FAILED_AFTER], 3);
    expect(after).toEqual(before);
    expect(after).toMatchObject({ cause: 'verify_repair', count: 3 });
  });

  it('within the production repair budget neither shape is flagged', () => {
    expect(detect([FAILED_BEFORE, FAILED_BEFORE, FAILED_BEFORE], 4)).toBeNull();
    expect(detect([FAILED_AFTER, FAILED_AFTER, FAILED_AFTER], 4)).toBeNull();
  });

  it('failing rounds that end in a passed round are not flagged', () => {
    expect(detect([FAILED_AFTER, FAILED_AFTER, PASSED_AFTER], 4)).toBeNull();
  });

  it('the after shape never records more admissions than the before shape', () => {
    const count = (rounds: string[][]) =>
      windowOf(rounds).filter((t) => t.cause === 'verify_review_admitted').length;
    expect(count([FAILED_AFTER, FAILED_AFTER, PASSED_AFTER])).toBe(1);
    expect(count([FAILED_BEFORE, FAILED_BEFORE, FAILED_BEFORE])).toBe(3);
  });
});
