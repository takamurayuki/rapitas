/**
 * verifier-ground-truth — measured through a verification job
 *
 * The pre-verifier measurement runs as a recorded verification job, so the
 * verifier's own run on the same code can reuse it instead of running lint/
 * typecheck/tests again (2026-12-07). When the job path fails, the block is
 * still measured directly, as before.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: { findFirst: async () => ({ id: 5 }) },
    task: { findUnique: async () => ({ acceptanceCriteria: null }) },
  },
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => [],
}));
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement: async () => {},
}));
const direct = mock(async () => ({
  ok: false,
  verdict: 'fail',
  summary: 'direct',
  changedFiles: [],
  checks: [],
}));
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: direct,
  renderVerificationMarkdown: (r: { summary: string }) => `RENDERED ${r.summary}`,
  requiresTestsForTask: () => true,
}));

const begin = mock(async (..._a: unknown[]) => ({
  runId: 'run-1',
  cacheInputsBefore: {},
  keyBefore: 'k',
}));
let jobResult: unknown = null;
const runAndRecord = mock(async (..._a: unknown[]) => jobResult);
let beginFails = false;
// Mirrors every value export of the module.
mock.module('./verification-job-runner', () => ({
  beginVerificationRun: async (...a: unknown[]) => {
    if (beginFails) throw new Error('timeline down');
    return begin(...a);
  },
  runVerificationGateAndRecord: runAndRecord,
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => null,
}));

const { buildGroundTruthBlock } = await import('./verifier-ground-truth');

const args = {
  taskId: 1825,
  task: { title: 't', description: null },
  language: 'en' as const,
  worktreePath: '/wt',
  preferredBaseBranch: 'develop',
  diffFingerprint: 'fp',
};

beforeEach(() => {
  beginFails = false;
  jobResult = { ok: true, verdict: 'pass', summary: 'via-job', changedFiles: [], checks: [] };
  direct.mockClear();
  begin.mockClear();
  runAndRecord.mockClear();
});

test('measures through a recorded verification job, not a direct run', async () => {
  const block = await buildGroundTruthBlock(args);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(begin.mock.calls[0]?.[0]).toBe(1825);
  expect(begin.mock.calls[0]?.[1]).toBe('/wt');
  expect(runAndRecord).toHaveBeenCalledTimes(1);
  expect(direct).not.toHaveBeenCalled();
  expect(block).toContain('RENDERED via-job');
  expect(block).toContain('(overall: ✅ pass)');
});

test('falls back to a direct run when the job cannot start', async () => {
  beginFails = true;
  const block = await buildGroundTruthBlock(args);
  expect(direct).toHaveBeenCalledTimes(1);
  expect(block).toContain('RENDERED direct');
});

test('falls back to a direct run when the job produced no result', async () => {
  jobResult = null;
  const block = await buildGroundTruthBlock(args);
  expect(direct).toHaveBeenCalledTimes(1);
  expect(block).toContain('RENDERED direct');
});
