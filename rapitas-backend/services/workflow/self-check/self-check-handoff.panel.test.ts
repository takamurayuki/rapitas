/**
 * self-check-handoff.panel.test (task 1587)
 *
 * The handoff decision over the panel's states: carried findings hold until
 * dismissed or resolved, and a failed read of them holds instead of passing.
 * Split from self-check-handoff.test.ts (300-line limit).
 */
import { describe, expect, test } from 'bun:test';
import { decideHandoff, type HandoffInput } from './self-check-handoff';
import { buildScenarioRows } from '../../agents/verification/review-criteria';
import type { SelfReviewFinding, SelfReviewResult } from './self-review-runner';

const CRITERIA = ['照会に失敗したら撤退する'];
const ROWS = buildScenarioRows(CRITERIA);

const carried: SelfReviewFinding = {
  key: 'ordering|-|a.ts|L2',
  perspective: 'ordering',
  scenarioId: null,
  severity: 'major',
  criterion: null,
  summary: '順番が入れ替わると壊れる',
  evidence: 'a.ts:2',
  paths: ['a.ts'],
  file: 'a.ts',
  line: 2,
  fileHash: 'h',
};

function withReview(over: Partial<SelfReviewResult>, dismissed: string[] = []): HandoffInput {
  return {
    job: {
      runId: 'r1',
      status: 'completed',
      ok: true,
      unverifiable: false,
      fingerprintAtFinish: 'fp',
      selfReview: { status: 'ok', model: 'm', findings: [], scenarioRows: ROWS, ...over },
    },
    record: {
      runId: 'r1',
      rows: ROWS.map((r) => ({ id: r.id, tests: ['a.test.ts'] })),
      dismissals: dismissed.map((key) => ({ key, reason: '根拠のある却下の理由です' })),
    },
    currentFingerprint: 'fp',
    acceptanceCriteria: CRITERIA,
  };
}

describe('carried panel findings (task 1587)', () => {
  test('held until dismissed; resolved (empty) findings are ready', () => {
    const held = decideHandoff(withReview({ findings: [carried] }));
    expect(held.blockers.map((b) => b.kind)).toEqual(['unprocessed_findings']);
    expect(decideHandoff(withReview({ findings: [carried] }, [carried.key])).ready).toBe(true);
    expect(decideHandoff(withReview({ findings: [] })).ready).toBe(true);
  });

  test('carry_unavailable holds instead of passing as a note', () => {
    const d = decideHandoff(withReview({ status: 'carry_unavailable' }));
    expect(d.ready).toBe(false);
    expect(d.blockers.map((b) => b.kind)).toEqual(['unprocessed_findings']);
    expect(d.blockers[0]!.detail).toContain('run-verification をやり直す');
  });

  test.each(['aggregation_failed', 'save_failed', 'panel_consumed'] as const)(
    '%s is a note only',
    (status) => {
      const d = decideHandoff(withReview({ status }));
      expect(d.ready).toBe(true);
      expect(d.notes.map((n) => n.kind)).toEqual(['self_review_unavailable']);
    },
  );
});
