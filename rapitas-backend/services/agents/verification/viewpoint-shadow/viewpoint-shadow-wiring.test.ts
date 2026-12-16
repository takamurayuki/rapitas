/**
 * viewpoint-shadow-wiring tests
 *
 * The viewpoint shadow reached through the production review entry point
 * (reviewDiffAdversarially): a decided review ends with three viewpoint_shadow
 * records and an unchanged production result. Removing the call in
 * two-seat-jury-run.ts leaves zero records and fails this file.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const CODE = [{ filename: 'services/a.ts', status: 'modified', patch: '+x' }];
let diffFiles: Array<{ filename: string; status: string; patch: string }> = CODE;
mock.module('../../orchestrator/git-operations/core/diff-structured', () => ({
  getDiff: mock(async () => diffFiles),
}));

const SEAT_MARK = '## この審査での観点';
const passReply = JSON.stringify({ verdict: 'pass', severity: 0, reasons: [], findings: [] });
const seatReply = JSON.stringify(
  ['AC1', 'AC2'].map((target) => ({
    target,
    verdict: 'issue',
    severity: 'minor',
    summary: 's',
    evidence: 'e',
  })),
);
type Sent = { model: string; messages: Array<{ content: string }> };
const sendAIMessage = mock(async (o: Sent) => ({
  content: o.messages[0]!.content.includes(SEAT_MARK) ? seatReply : passReply,
  tokensUsed: 10,
}));
mock.module('../../../../utils/ai-client', () => ({ sendAIMessage, getAuxAiMode: () => 'cli' }));
mock.module('../../../ai/model-tier-table/configured-vendors', () => ({
  resolveConfiguredVendors: async () => ({ configured: ['anthropic', 'openai'], unconfigured: [] }),
}));
mock.module('../../../workflow/workflow-file-utils', () => ({
  resolveWorkflowDir: mock(async () => ({ dir: '/wf/1' })),
  readWorkflowFile: mock(async () => 'plan content'),
}));
type Event = { eventType: string; payload: Record<string, unknown> };
const appendEvent = mock(async (_e: Event) => ({ id: 1 }));
mock.module('../../../memory/timeline', () => ({
  appendEvent,
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
mock.module('../review-cost-record', () => ({ recordReviewCost: mock(async () => 0) }));
mock.module('../../../observability/decision-trace', () => ({ recordDecision: async () => {} }));
mock.module('../../../workflow/verifier-tier-relief/relief-ledger', () => ({
  loadProblems: mock(async () => []),
}));
let slots: Array<{ actorId: string; payload: string }> = [];
mock.module('../../../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: mock(async () => null),
      findMany: mock(async () => [{ modelName: 'claude-opus-5-5' }]),
    },
    agentExecutionConfig: { findUnique: mock(async () => null) },
    task: {
      findUnique: mock(async () => ({
        title: 'Task',
        acceptanceCriteria: JSON.stringify(['first', 'second']),
      })),
    },
    timelineEvent: {
      count: mock(async () => slots.length),
      findMany: mock(async () => []),
      findFirst: mock(async () => null),
      create: mock(async (q: { data: { actorId: string; payload: string } }) => {
        slots.push(q.data);
        return { id: slots.length };
      }),
    },
    $transaction: async (op: (tx: unknown) => unknown) =>
      op((await import('../../../../config/database')).prisma),
  },
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const { reviewDiffAdversarially, resetJurorHealth } = await import('../adversarial-diff-review');
const { flushViewpointShadows } = await import('./viewpoint-shadow-run');

const recorded = () =>
  appendEvent.mock.calls.map((c) => c[0]).filter((e) => e.eventType === 'viewpoint_shadow');

beforeEach(() => {
  diffFiles = CODE;
  slots = [];
  sendAIMessage.mockClear();
  appendEvent.mockClear();
  resetJurorHealth();
});

describe('wiring: production review end creates three viewpoint_shadow records', () => {
  test('a decided review leaves one record per seat and the same verdict', async () => {
    const result = await reviewDiffAdversarially({ taskId: 7, worktreePath: '/wt' });
    await flushViewpointShadows();
    expect(result.verdict).toBe('pass');
    expect(recorded().map((e) => [e.payload.seat, e.payload.outcome])).toEqual([
      ['logic', 'complete'],
      ['tests', 'complete'],
      ['failure', 'complete'],
    ]);
    expect(recorded()[0]!.payload.taskId).toBe(7);
    expect(recorded().map((e) => e.payload.kind)).toEqual(['seat', 'seat', 'seat']);
    // One reservation slot for the whole run of three seats.
    expect(slots).toHaveLength(1);
    expect(
      sendAIMessage.mock.calls.filter((c) => c[0].messages[0]!.content.includes(SEAT_MARK)),
    ).toHaveLength(3);
  });

  test('a protected diff leaves one skipped record and no seat call', async () => {
    diffFiles = [
      { filename: 'services/agents/verification/x.ts', status: 'modified', patch: '+x' },
    ];
    await reviewDiffAdversarially({ taskId: 7, worktreePath: '/wt' });
    await flushViewpointShadows();
    expect(recorded().map((e) => [e.payload.seat, e.payload.outcome, e.payload.reason])).toEqual([
      ['all', 'skipped', 'protected-diff'],
    ]);
    expect(
      sendAIMessage.mock.calls.filter((c) => c[0].messages[0]!.content.includes(SEAT_MARK)),
    ).toHaveLength(0);
  });
});
