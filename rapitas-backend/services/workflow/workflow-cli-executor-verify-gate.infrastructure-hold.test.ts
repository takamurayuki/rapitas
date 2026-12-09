/**
 * workflow-cli-executor-verify-gate.infrastructure-hold.test
 *
 * Task 1890: the CLI epilogue holds an unreadable test count instead of
 * bouncing it, and leaves a hold the HTTP save just wrote alone. Runs the real
 * validator, helpers and blocked writer.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createBlockedWriteFakeDb,
  liveFakeDb,
  metadataOf,
} from '../../tests/helpers/blocked-write-fake-db';

let fake = createBlockedWriteFakeDb();
const prisma = liveFakeDb(() => fake.db);
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../config', () => ({ prisma, createLogger: () => logger, logger }));
mock.module('../../config/database', () => ({ prisma, ensureDatabaseConnection: async () => {} }));

const review = mock(async () => ({ committed: false, reason: 'no_mismatch' }));
mock.module('./requirement-replan-service', () => ({ attemptRequirementReplan: review }));
const attemptVerifyRepair = mock(async () => ({ bounced: true, newStatus: 'plan_approved' }));
mock.module('./verify-self-repair', () => ({
  attemptVerifyRepair,
  hasFreshVerifyRejection: async () => false,
}));
mock.module('./verify-gate-finalize', () => ({
  settleBehindHttpReview: async (_taskId: number, status: string) => ({
    proceed: true,
    status,
    baseline: {},
  }),
  asPhaseStatus: (status: string) => status,
  finalizeReviewedVerify: async () => {},
  yieldToOverridePublish: async () => null,
}));
mock.module('./verify-claim-loader', () => ({
  loadMeasuredVerification: async () => ({
    job: {
      runId: 'r1',
      revision: 's1',
      status: 'completed',
      ok: false,
      checks: [{ name: 'test', ran: false, ok: false, errorCount: 0, unverifiable: true }],
    },
  }),
}));

const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');
const { validateOutputWithMeasured } = await import('./workflow-cli-executor-helpers');

const CONTENT = [
  '## テスト結果',
  '```json:verify-claim',
  '{"version":1,"overall":"success","runId":"r1","sha":"s1","tests":{"ran":false,"failed":0,"passed":null},"criteria":[]}',
  '```',
].join('\n');

const run = async () =>
  resolveVerifyPhaseStatus({
    taskId: 1,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 4 },
    currentWfStatus: 'in_progress',
    fileContent: CONTENT,
    validation: await validateOutputWithMeasured(1, 'verify', CONTENT),
    resolvedWorktreePath: null,
  });

beforeEach(() => {
  fake = createBlockedWriteFakeDb({ tasks: [{ id: 1 }] });
  review.mockClear();
  attemptVerifyRepair.mockClear();
});

describe('resolveVerifyPhaseStatus — 基盤の保留（task 1890）', () => {
  test('CLI 後処理は件数を読めない場合に保留する', async () => {
    expect(await run()).toBe('in_progress');
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(fake.state.tasks[0].status).toBe('blocked');
    expect(fake.state.rows).toHaveLength(1);
    expect(fake.state.rows[0]).toMatchObject({
      cause: 'verification_unverifiable_hold',
      actor: 'verifier',
      sessionId: 4,
    });
    expect(metadataOf(fake.state.rows[0])).toMatchObject({ unverifiableChecks: ['test'] });
  });

  test('直近が基盤の保留なら後始末は何もしない', async () => {
    await run();
    review.mockClear();
    expect(await run()).toBe('in_progress');
    expect(review).not.toHaveBeenCalled();
    expect(attemptVerifyRepair).not.toHaveBeenCalled();
    expect(fake.state.rows).toHaveLength(1);
  });
});
