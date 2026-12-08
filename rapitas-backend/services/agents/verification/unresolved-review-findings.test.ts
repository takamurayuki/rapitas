/**
 * unresolved-review-findings テスト
 *
 * What the previous decided review left open, and what that makes of a jury
 * nobody answered — including the 1858 order (gating fail, then both seats
 * silent) through the production entry point reviewDiffAdversarially.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

type Row = { payload?: string; metadata?: string | null; createdAt: Date };
let events: Row[] = [];
let resolutions: Row[] = [];
let readFails = false;
const prismaFake = {
  timelineEvent: {
    findMany: async (a: { take: number }) => {
      if (readFails) throw new Error('db down');
      return [...events]
        .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
        .slice(0, a.take);
    },
  },
  workflowTransition: { findMany: async () => resolutions },
  task: {
    findUnique: async () => ({ title: 'T', description: 'd', acceptanceCriteria: null }),
  },
};
mock.module('../../../config/database', () => ({ prisma: prismaFake }));
mock.module('../../workflow/workflow-file-utils', () => ({
  readWorkflowFile: async () => '',
  resolveWorkflowDir: async () => null,
}));
mock.module('../../memory/timeline', () => ({
  appendEvent: async () => ({ id: 1 }),
  // Like the real one: payloads come back parsed, and a corrupt one fails the page.
  queryEvents: async (o: { limit: number }) => {
    const rows = await prismaFake.timelineEvent.findMany({ take: o.limit });
    return {
      events: rows.map((e) => ({ ...e, payload: JSON.parse(e.payload as string) })),
      total: rows.length,
    };
  },
}));
mock.module('../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: async () => [
    { filename: 'scripts/x.cjs', status: 'M', additions: 1, deletions: 0, patch: '+a' },
  ],
}));
mock.module('../../task/task-resolver', () => ({
  resolvePreferredBaseBranch: async () => null,
  resolveTaskWithThemeAndCategory: async () => null,
}));
mock.module('./jury-measurement-inputs', () => ({
  loadJuryMeasurementInputs: async () => ({
    measuredVerification: null,
    verifyClaim: null,
    stale: false,
  }),
}));
const silentJurors = [
  { provider: 'openai', seatId: 'reviewer-1', role: 'reviewer', verdict: 'unknown' },
  { provider: 'anthropic', seatId: 'reviewer-2', role: 'reviewer', verdict: 'unknown' },
];
mock.module('./two-seat-jury-run', () => ({
  runTwoSeatJury: async () => ({
    result: { verdict: 'unknown', severity: 0, reasons: [], judged: false, jurors: silentJurors },
    planned: [],
    asked: [],
    seating: [],
  }),
}));
mock.module('./review-post-filters', () => ({
  applyReviewPostFilters: async (r: unknown) => r,
}));
mock.module('./review-cost-record', () => ({ recordReviewCost: async () => 0 }));

const { readUnresolvedReviewFindings, REVIEW_HISTORY_LIMIT } =
  await import('./unresolved-review-findings');
const { decideUnavailableJury } = await import('./jury-unavailable-outcome');
const { reviewDiffAdversarially } = await import('./adversarial-diff-review');
const { REVIEW_HOLD_RESOLVED_CAUSE } = await import('../../workflow/review-hold-state');

const SECURITY_FINDING = {
  severity: 'major',
  kind: 'security',
  summary: '時計の巻き戻りで親プロセスを停止できる',
  evidence: 'scripts/process-kill/decide/protection.cjs:1',
  gating: true,
  verification: 'holds',
};

const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 21, minute));

function review(
  minute: number,
  verdict: string,
  opts: { seats?: string[]; findings?: unknown[]; taskId?: number } = {},
): Row {
  const seats = opts.seats ?? ['fail', 'fail'];
  return {
    createdAt: at(minute),
    payload: JSON.stringify({
      taskId: opts.taskId ?? 1,
      verdict,
      jurors: seats.map((v) => ({ role: 'reviewer', verdict: v })),
      findings: opts.findings ?? [SECURITY_FINDING],
    }),
  };
}

const silent = (minute: number, verdict = 'unknown') =>
  review(minute, verdict, { seats: ['unknown', 'unknown'], findings: [] });

const resolution = (minute: number, action: string): Row => ({
  createdAt: at(minute),
  metadata: JSON.stringify({ action }),
});

const read = () => readUnresolvedReviewFindings(1);

const unavailable = () =>
  decideUnavailableJury(
    { taskId: 1, changedFiles: ['scripts/x.cjs'], title: 'T', description: 'd' },
    { verdict: 'unknown', severity: 0, reasons: [], judged: false },
  );

beforeEach(() => {
  events = [];
  resolutions = [];
  readFails = false;
});

describe('readUnresolvedReviewFindings', () => {
  test('none when there is no review history', async () => {
    expect((await read()).state).toBe('none');
  });

  test('undecided hold between does not hide the earlier fail', async () => {
    events = [review(1, 'fail'), silent(2, 'hold')];
    // A verifier seat answering is not a reviewer decision.
    events.push({
      createdAt: at(3),
      payload: JSON.stringify({
        taskId: 1,
        verdict: 'pass',
        jurors: [{ role: 'verifier', verdict: 'pass' }],
      }),
    });
    const r = await read();
    expect(r.state).toBe('unresolved');
    expect(r.state === 'unresolved' && r.findings).toHaveLength(1);
  });

  test('dispute hold then accept then unavailable stays unresolved', async () => {
    events = [
      review(1, 'hold', {
        seats: ['pass', 'fail'],
        findings: [{ ...SECURITY_FINDING, gating: false, verification: 'undetermined' }],
      }),
      silent(3),
    ];
    resolutions = [resolution(2, 'accept')];
    const r = await read();
    expect(r.state === 'unresolved' && r.findings).toHaveLength(1);
  });

  test('decided ineligible_verifier hold counts as unresolved', async () => {
    events = [review(1, 'hold', { seats: ['pass', 'pass'], findings: [] })];
    expect(await read()).toMatchObject({ state: 'unresolved', findings: [] });
  });

  test('fail with only refuted or non-gating findings is resolved', async () => {
    events = [
      review(1, 'fail', {
        findings: [
          { ...SECURITY_FINDING, verification: 'refuted' },
          { ...SECURITY_FINDING, gating: false, verification: undefined },
        ],
      }),
    ];
    expect((await read()).state).toBe('resolved');
  });

  test('later pass resolves', async () => {
    events = [review(1, 'fail'), review(2, 'pass', { seats: ['pass', 'pass'] })];
    expect((await read()).state).toBe('resolved');
  });

  test('a decided event with an unknown total is skipped for an older one', async () => {
    events = [review(1, 'fail'), review(2, 'unknown', { seats: ['pass', 'unknown'] })];
    expect((await read()).state).toBe('unresolved');
  });

  test('override after fail resolves, accept does not', async () => {
    events = [review(1, 'fail')];
    resolutions = [resolution(2, 'accept')];
    expect((await read()).state).toBe('unresolved');
    resolutions = [resolution(2, 'override')];
    expect((await read()).state).toBe('resolved');
  });

  test('override at the same millisecond does not resolve', async () => {
    events = [review(1, 'fail')];
    resolutions = [resolution(1, 'override')];
    expect((await read()).state).toBe('unresolved');
  });

  test('skips unparsable or foreign payloads', async () => {
    events = [
      review(1, 'fail'),
      { createdAt: at(2), payload: '{broken' },
      { createdAt: at(3), payload: 'null' },
      review(4, 'pass', { seats: ['pass'], taskId: 2 }),
    ];
    expect((await read()).state).toBe('unresolved');
  });

  test('50 undecided events read as unknown', async () => {
    events = Array.from({ length: REVIEW_HISTORY_LIMIT }, (_, i) => silent(i));
    expect(REVIEW_HISTORY_LIMIT).toBe(50);
    expect((await read()).state).toBe('unknown');
    events = events.slice(1);
    expect((await read()).state).toBe('none');
  });

  test('read failure fails closed', async () => {
    readFails = true;
    expect((await read()).state).toBe('unknown');
    expect(await unavailable()).toMatchObject({
      verdict: 'hold',
      awaitingHuman: { reason: 'jury_wait_unresolved_findings' },
    });
  });

  test('the override cause matches the one the resolution writes', async () => {
    const { RESOLVED_CAUSE } = await import('./unresolved-review-findings');
    expect(RESOLVED_CAUSE).toBe(REVIEW_HOLD_RESOLVED_CAUSE);
  });
});

describe('decideUnavailableJury', () => {
  test('1858 sequence: unavailable jury after a gating fail holds for a wait', async () => {
    events = [review(7, 'fail')];
    const r = await unavailable();
    expect(r.verdict).toBe('hold');
    expect(r.awaitingHuman?.reason).toBe('jury_wait_unresolved_findings');
    expect(r.awaitingHuman?.detail).toContain('1件');
    expect(r.awaitingHuman?.detail).toContain('30分');
    expect(r.findings?.[0]?.summary).toBe(SECURITY_FINDING.summary);
    expect(r.severity).toBe(70);
  });

  test('low-risk without a prior failure proceeds as unknown', async () => {
    expect((await unavailable()).verdict).toBe('unknown');
    events = [review(1, 'pass', { seats: ['pass', 'pass'] })];
    expect((await unavailable()).verdict).toBe('unknown');
  });

  test('high risk still goes straight to a person', async () => {
    events = [review(7, 'fail')];
    const r = await decideUnavailableJury(
      { taskId: 1, changedFiles: ['rapitas-backend/services/auth/login.ts'], title: 'T' },
      { verdict: 'unknown', severity: 0, reasons: [], judged: false },
    );
    expect(r.awaitingHuman?.reason).toBe('jury_unavailable_high_risk');
  });
});

describe('reviewDiffAdversarially (production entry)', () => {
  test('reviewDiffAdversarially holds for a wait when a gating fail is unresolved', async () => {
    events = [review(7, 'fail')];
    const r = await reviewDiffAdversarially({ taskId: 1, worktreePath: '/wt' });
    expect(r.verdict).toBe('hold');
    expect(r.awaitingHuman?.reason).toBe('jury_wait_unresolved_findings');
  });
});
