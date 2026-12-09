/**
 * self-check-handoff.test
 *
 * The pure handoff decision (task 1583, acceptance criterion 1): the three
 * self-checks — scenario coverage, the diff-review-equal self-review, the
 * common perspectives — must pass before the verifier, and each blocker kind
 * holds the handoff on its own.
 */
import { describe, expect, test } from 'bun:test';
import {
  countConsecutiveHolds,
  countPriorQuestions,
  decideHandoff,
  type HandoffInput,
  type HandoffJob,
} from './self-check-handoff';
import { buildHoldQuestion } from './self-check-question';
import { buildScenarioRows } from '../../agents/verification/review-criteria';
import type { SelfReviewFinding, SelfReviewResult } from './self-review-runner';

const CRITERIA = ['照会に失敗したら撤退する'];
const ROWS = buildScenarioRows(CRITERIA);

function finding(over: Partial<SelfReviewFinding> = {}): SelfReviewFinding {
  return {
    key: 'read_failure|AC1|a.ts',
    perspective: 'read_failure',
    scenarioId: 'AC1-read_failure',
    severity: 'major',
    criterion: '受入基準1',
    summary: '照会の失敗で撤退しない',
    evidence: 'a.ts:3',
    paths: ['a.ts'],
    ...over,
  };
}

function review(over: Partial<SelfReviewResult> = {}): SelfReviewResult {
  return { status: 'ok', model: 'm', findings: [], scenarioRows: ROWS, ...over };
}

function job(over: Partial<HandoffJob> = {}): HandoffJob {
  return {
    runId: 'r1',
    status: 'completed',
    ok: true,
    unverifiable: false,
    fingerprintAtFinish: 'fp',
    selfReview: review(),
    ...over,
  };
}

const allCovered = ROWS.map((r) => ({ id: r.id, tests: ['a.test.ts'] }));

function input(over: Partial<HandoffInput> = {}): HandoffInput {
  return {
    job: job(),
    record: { runId: 'r1', rows: allCovered, dismissals: [] },
    currentFingerprint: 'fp',
    acceptanceCriteria: CRITERIA,
    ...over,
  };
}

const kinds = (i: HandoffInput) => decideHandoff(i).blockers.map((b) => b.kind);

describe('decideHandoff', () => {
  test('ready when machine checks pass, every row is covered and no finding is open', () => {
    expect(decideHandoff(input())).toEqual({ ready: true, blockers: [], notes: [] });
  });

  test.each([
    ['no job', { job: null }, 'no_self_verification'],
    ['running job', { job: job({ status: 'running' }) }, 'no_self_verification'],
    ['failed job', { job: job({ status: 'failed' }) }, 'no_self_verification'],
    ['interrupted job', { job: job({ status: 'interrupted' }) }, 'no_self_verification'],
    ['code changed after the run', { currentFingerprint: 'fp2' }, 'stale_self_verification'],
    ['machine checks failed', { job: job({ ok: false }) }, 'machine_checks_failed'],
    ['no record', { record: null }, 'no_self_check_record'],
    [
      'record of an older run',
      { record: { runId: 'r0', rows: allCovered, dismissals: [] } },
      'stale_self_check_record',
    ],
    [
      'a row without a test or reason',
      { record: { runId: 'r1', rows: allCovered.slice(1), dismissals: [] } },
      'missing_coverage',
    ],
    [
      'an open finding',
      { job: job({ selfReview: review({ findings: [finding()] }) }) },
      'unprocessed_findings',
    ],
  ] as const)('%s → blocker', (_label, over, kind) => {
    const d = decideHandoff(input(over as Partial<HandoffInput>));
    expect(d.ready).toBe(false);
    expect(d.blockers.map((b) => b.kind)).toContain(kind);
  });

  test('a dismissed finding no longer blocks', () => {
    const d = decideHandoff(
      input({
        job: job({ selfReview: review({ findings: [finding()] }) }),
        record: {
          runId: 'r1',
          rows: allCovered,
          dismissals: [{ key: 'read_failure|AC1|a.ts', reason: 'already covered by a.test.ts:12' }],
        },
      }),
    );
    expect(d.ready).toBe(true);
  });

  test('a not-applicable reason covers a row', () => {
    const rows = ROWS.map((r) => ({ id: r.id, notApplicable: 'pure function, no I/O here' }));
    expect(decideHandoff(input({ record: { runId: 'r1', rows, dismissals: [] } })).ready).toBe(
      true,
    );
  });

  test('a minor finding is a note, not a blocker (shared severity definition)', () => {
    const d = decideHandoff(
      input({ job: job({ selfReview: review({ findings: [finding({ severity: 'minor' })] }) }) }),
    );
    expect(d.ready).toBe(true);
    expect(d.notes.map((n) => n.kind)).toContain('minor_findings');
  });

  test.each([
    ['model failed', { job: job({ selfReview: review({ status: 'model_failed' }) }) }],
    ['timeout', { job: job({ selfReview: review({ status: 'timeout' }) }) }],
    ['unparseable', { job: job({ selfReview: review({ status: 'unparseable' }) }) }],
    ['off', { job: job({ selfReview: review({ status: 'off' }) }) }],
  ] as const)('self-review %s is a note only', (_l, over) => {
    const d = decideHandoff(input(over as Partial<HandoffInput>));
    expect(d.ready).toBe(true);
    expect(d.notes.map((n) => n.kind)).toContain('self_review_unavailable');
  });

  // NOTE: Task 1583 F2 — only a missing fingerprint with passing checks is a note;
  // an unconfirmed run without a reason is now held (self-check-handoff.inputs-changed.test.ts).
  test('environment-unverifiable with a matching fingerprint is a note only', () => {
    const d = decideHandoff(
      input({
        job: job({
          ok: false,
          unverifiable: true,
          unverifiableReason: 'fingerprint_unavailable',
          machineChecksOk: true,
          failedCheckNames: [],
        }),
      }),
    );
    expect(d.ready).toBe(true);
    expect(d.notes.map((n) => n.kind)).toContain('environment_unverifiable');
  });

  test('an uncomputable fingerprint is a note only', () => {
    const d = decideHandoff(input({ currentFingerprint: null }));
    expect(d.ready).toBe(true);
    expect(d.notes.map((n) => n.kind)).toContain('fingerprint_unavailable');
  });

  test('no criteria → no rows to cover → no missing_coverage', () => {
    const d = decideHandoff(
      input({
        acceptanceCriteria: [],
        job: job({ selfReview: undefined }),
        record: { runId: 'r1', rows: [], dismissals: [] },
      }),
    );
    expect(d.blockers).toEqual([]);
  });

  test('without a self-review the rows come from the criteria', () => {
    expect(
      kinds(
        input({
          job: job({ selfReview: undefined }),
          record: { runId: 'r1', rows: [], dismissals: [] },
        }),
      ),
    ).toEqual(['missing_coverage']);
  });

  test('several blockers are reported together', () => {
    expect(
      kinds(
        input({
          job: job({ ok: false, selfReview: review({ findings: [finding()] }) }),
          currentFingerprint: 'fp2',
          record: { runId: 'r1', rows: [], dismissals: [] },
        }),
      ),
    ).toEqual([
      'stale_self_verification',
      'machine_checks_failed',
      'missing_coverage',
      'unprocessed_findings',
    ]);
  });
});

describe('countConsecutiveHolds', () => {
  test.each([
    [[], 0],
    [['self_check_hold'], 1],
    [
      [
        'phase_completed:implementer',
        'self_check_hold',
        'phase_completed:implementer',
        'self_check_hold',
      ],
      2,
    ],
    [['self_check_hold', 'question_resolved', 'self_check_hold'], 1],
    [['phase_completed:implementer', 'verify_repair', 'self_check_hold'], 0],
  ] as const)('%j → %i', (causes, n) => {
    expect(countConsecutiveHolds(causes)).toBe(n);
  });
});

describe('countPriorQuestions', () => {
  test('counts questions through holds and answers, stops at another cause', () => {
    expect(
      countPriorQuestions([
        'self_check_hold',
        'phase_completed:implementer',
        'question_resolved',
        'self_check_question',
        'self_check_hold',
        'verify_repair',
        'self_check_question',
      ]),
    ).toBe(1);
  });
});

describe('buildHoldQuestion', () => {
  const currentCycle = ['self_check_hold', 'phase_completed:implementer'];
  const answered = ['question_auto_adopted', 'question_resolved', 'self_check_question'];
  const decision = decideHandoff(input({ record: null }));
  const block = (md: string) =>
    JSON.parse(md.split('```json:options')[1]!.split('```')[0]!) as {
      kind: string;
      questions: {
        recommended: string;
        freeTextRequired: boolean;
        options: { key: string; planRevision?: boolean }[];
      }[];
    };

  test('first question recommends going back to the implementer', () => {
    const priorQuestions = countPriorQuestions([...currentCycle, 'verify_repair', ...answered]);
    expect(priorQuestions).toBe(0);
    const q = block(buildHoldQuestion({ taskTitle: 't', decision, priorQuestions }));
    expect(q.kind).toBe('execution_continuation');
    expect(q.questions[0]!.recommended).toBe('A');
    expect(q.questions[0]!.freeTextRequired).toBe(false);
    expect(q.questions[0]!.options.find((o) => o.key === 'B')?.planRevision).toBe(true);
  });

  test('a later question asks a person without a recommendation', () => {
    const priorQuestions = countPriorQuestions([...currentCycle, ...answered]);
    expect(priorQuestions).toBe(1);
    const q = block(buildHoldQuestion({ taskTitle: 't', decision, priorQuestions }));
    expect(q.questions[0]!.recommended).toBe('');
    expect(q.questions[0]!.freeTextRequired).toBe(true);
  });

  test('lists every blocker kind', () => {
    expect(buildHoldQuestion({ taskTitle: 't', decision, priorQuestions: 0 })).toContain(
      'no_self_check_record',
    );
  });
});
