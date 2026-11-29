/**
 * self-check-handoff.inputs-changed.test
 *
 * Task 1583, verification round 1 F2 and plan review 1–2: an unconfirmed
 * self-verification must not pass as "environment". A run whose inputs
 * changed mid-check holds the handoff; a failed machine check holds it even
 * when the fingerprint was unavailable; only a run whose checks all passed
 * and whose fingerprint alone was missing is a note.
 */
import { describe, expect, test } from 'bun:test';
import { decideHandoff, type HandoffInput, type HandoffJob } from './self-check-handoff';
import { buildScenarioRows } from '../../agents/verification/review-criteria';

const CRITERIA = ['a criterion'];
const ROWS = buildScenarioRows(CRITERIA);

function job(over: Partial<HandoffJob>): HandoffJob {
  return {
    runId: 'r1',
    status: 'completed',
    ok: false,
    unverifiable: true,
    fingerprintAtFinish: 'B',
    selfReview: { status: 'ok', model: 'm', findings: [], scenarioRows: ROWS },
    ...over,
  };
}

function input(j: HandoffJob, currentFingerprint: string | null = 'B'): HandoffInput {
  return {
    job: j,
    record: {
      runId: 'r1',
      rows: ROWS.map((r) => ({ id: r.id, tests: ['a.test.ts'] })),
      dismissals: [],
    },
    currentFingerprint,
    acceptanceCriteria: CRITERIA,
  };
}

const kinds = (i: HandoffInput) => decideHandoff(i).blockers.map((b) => b.kind);
const noteKinds = (i: HandoffInput) => decideHandoff(i).notes.map((n) => n.kind);

describe('unconfirmed self-verification (F2)', () => {
  test('started at A, changed to B mid-check, recorded and judged at B → held', () => {
    const i = input(
      job({ unverifiableReason: 'inputs_changed', machineChecksOk: true, failedCheckNames: [] }),
    );
    expect(decideHandoff(i).ready).toBe(false);
    expect(kinds(i)).toEqual(['inputs_changed_during_check']);
    expect(noteKinds(i)).not.toContain('environment_unverifiable');
  });

  test('inputs changed and a check failed → both blockers', () => {
    const i = input(
      job({
        unverifiableReason: 'inputs_changed',
        machineChecksOk: false,
        failedCheckNames: ['test'],
      }),
    );
    expect(kinds(i)).toEqual(['machine_checks_failed', 'inputs_changed_during_check']);
  });

  test('an unconfirmed run recorded before the reason existed → held', () => {
    const i = input(job({}));
    expect(decideHandoff(i).ready).toBe(false);
    expect(kinds(i)).toContain('inputs_changed_during_check');
  });
});

describe('a failed check is never hidden by a missing fingerprint (review 1–2)', () => {
  test('fingerprint_unavailable with machineChecksOk:false → machine_checks_failed, no environment note', () => {
    const i = input(
      job({
        unverifiableReason: 'fingerprint_unavailable',
        machineChecksOk: false,
        failedCheckNames: ['lint'],
      }),
    );
    const d = decideHandoff(i);
    expect(d.ready).toBe(false);
    expect(kinds(i)).toEqual(['machine_checks_failed']);
    expect(d.blockers[0]!.detail).toContain('lint');
    expect(noteKinds(i)).not.toContain('environment_unverifiable');
  });

  test('fingerprint_unavailable and only failedCheckNames say a check failed → held', () => {
    const i = input(
      job({
        unverifiableReason: 'fingerprint_unavailable',
        machineChecksOk: true,
        failedCheckNames: ['format'],
      }),
    );
    expect(kinds(i)).toEqual(['machine_checks_failed']);
  });

  test('fingerprint_unavailable without a recorded verdict → held', () => {
    const i = input(job({ unverifiableReason: 'fingerprint_unavailable' }));
    expect(decideHandoff(i).ready).toBe(false);
    expect(kinds(i)).toEqual(['machine_checks_failed']);
  });

  test('fingerprint_unavailable, all checks passed, fingerprint matches → note only, ready', () => {
    const i = input(
      job({
        unverifiableReason: 'fingerprint_unavailable',
        machineChecksOk: true,
        failedCheckNames: [],
      }),
    );
    expect(decideHandoff(i)).toMatchObject({ ready: true, blockers: [] });
    expect(noteKinds(i)).toContain('environment_unverifiable');
  });

  test('a confirmed run with a failed check (old records without machineChecksOk) → held', () => {
    const i = input(job({ ok: false, unverifiable: false, fingerprintAtFinish: 'B' }));
    expect(kinds(i)).toEqual(['machine_checks_failed']);
  });
});
