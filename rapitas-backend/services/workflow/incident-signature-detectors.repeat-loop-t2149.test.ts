/**
 * incident-signature-detectors.repeat-loop-t2149.test
 *
 * Replays task 2146's window, which was filed as task 2149 although nothing
 * looped: every saved verify.md is followed by one `verifier_eligibility_deferred`
 * row, so three repair rounds wrote three of them.
 */
import { describe, expect, it } from 'bun:test';
import { detectRepeatLoop, type RepeatLoopTransition } from './incident-signature-detectors';

const DETECTED_AT_MS = Date.parse('2026-12-20T15:12:07.284Z');
const t = (iso: string, cause: string, actor = 'system'): RepeatLoopTransition => ({
  cause,
  createdAtMs: Date.parse(iso),
  actor,
});

const TASK_2146_WINDOW: RepeatLoopTransition[] = [
  t('2026-12-20T14:26:00.000Z', 'phase_completed:implementer', 'implementer'),
  t('2026-12-20T14:42:07.000Z', 'file_saved:verify'),
  t('2026-12-20T14:42:08.000Z', 'verifier_eligibility_deferred'),
  t('2026-12-20T14:43:32.000Z', 'verify_repair'),
  t('2026-12-20T14:44:57.122Z', 'phase_completed:implementer', 'implementer'),
  t('2026-12-20T14:54:05.824Z', 'file_saved:verify'),
  t('2026-12-20T14:54:08.326Z', 'verifier_eligibility_deferred'),
  t('2026-12-20T14:55:36.787Z', 'verify_repair'),
  t('2026-12-20T15:00:35.497Z', 'verify_repair_duplicate'),
  t('2026-12-20T15:01:33.233Z', 'verify_repair_duplicate'),
  t('2026-12-20T15:03:02.662Z', 'phase_completed:implementer', 'implementer'),
  t('2026-12-20T15:09:57.347Z', 'file_saved:verify'),
  t('2026-12-20T15:09:58.828Z', 'verifier_eligibility_deferred'),
  t('2026-12-20T15:11:40.096Z', 'verify_repair'),
];
const detect = (transitions: RepeatLoopTransition[]) =>
  detectRepeatLoop({
    transitions,
    nowMs: DETECTED_AT_MS,
    taskStatus: 'in-progress',
    repairBounceMinCount: 11,
  });

describe('detectRepeatLoop — verifier deferrals of a repair cycle (task 2149)', () => {
  it('does not flag one deferral per saved verify.md', () => {
    expect(detect(TASK_2146_WINDOW)).toBeNull();
  });

  it('still flags deferrals that no saved verify.md explains', () => {
    expect(detect(TASK_2146_WINDOW.filter((x) => x.cause !== 'file_saved:verify'))).toEqual({
      cause: 'verifier_eligibility_deferred',
      count: 3,
      via: 'general',
    });
  });

  it('still reports verify.md saved over and over without a repair', () => {
    expect(detect(TASK_2146_WINDOW.filter((x) => x.cause !== 'verify_repair'))).toMatchObject({
      cause: 'file_saved:verify',
      count: 3,
    });
  });
});
