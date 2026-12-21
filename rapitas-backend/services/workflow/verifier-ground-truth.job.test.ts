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
    workflowFile: {
      findUnique: async () => {
        if (planReadFails) throw new Error('db down');
        return planText === null ? null : { content: planText };
      },
    },
    task: {
      findUnique: async () => {
        if (taskReadFails) throw new Error('db down');
        return taskRow;
      },
    },
  },
}));
let planText: string | null = null;
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => planText }));
let criteriaForGate: string[] = [];
mock.module('../agents/verification/acceptance-self-check', () => ({
  resolveAcceptanceCriteria: () => criteriaForGate,
}));
const record = mock(async (..._a: unknown[]) => {});
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement: record,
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
let currentKey: string | null = 'fp-1';
let planReadFails = false;
let taskReadFails = false;
let taskRow: { acceptanceCriteria: null } | null = { acceptanceCriteria: null };
let onBegin: (() => void) | null = null;
let beginFails = false;
let beginRefuses = false;
// Mirrors every value export of the module.
mock.module('./verification-job-runner', () => ({
  beginVerificationRun: async (...a: unknown[]) => {
    onBegin?.();
    if (beginFails) throw new Error('timeline down');
    if (beginRefuses) throw new VerificationRefusedError('commit the merge first', 'r', 783);
    return begin(...a);
  },
  runVerificationGateAndRecord: runAndRecord,
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => currentKey,
}));

const completedJob = {
  runId: 'run-1',
  status: 'completed',
  revision: 'abc123',
  fingerprintAtFinish: 'fp-1',
  acceptanceCriteria: ['c1', 'c2'],
  checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42 }],
  commands: [
    {
      command: 'bun test --isolate x.test.ts',
      cwd: '/wt',
      exitCode: 0,
      signal: null,
      status: 'exited',
      check: 'test',
    },
  ],
};
let storedJob: Record<string, unknown> | null = completedJob;
let lookupFails = false;
// Mirrors every value export of the module.
mock.module('./verification-job-store', () => ({
  PROCESS_INSTANCE_ID: 'proc',
  STALE_RUNNING_MS: 1,
  correlationIdFor: (id: number) => `verification-${id}`,
  recordJobStart: async () => {},
  recordJobFinish: async () => {},
  getJobByRunId: async () => {
    if (lookupFails) throw new Error('events down');
    return storedJob;
  },
  getLatestJob: async () => null,
  findReusablePassingJob: async () => null,
}));

const { buildGroundTruthBlock } = await import('./verifier-ground-truth');
const { VerificationRefusedError } = await import('./verification-refusal');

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
  beginRefuses = false;
  lookupFails = false;
  criteriaForGate = [];
  planText = null;
  onBegin = null;
  taskReadFails = false;
  planReadFails = false;
  taskRow = { acceptanceCriteria: null };
  currentKey = 'fp-1';
  storedJob = completedJob;
  record.mockClear();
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

test('拒否されたら直接の測定に落ちず、未達のブロックを返す', async () => {
  beginRefuses = true;
  for (const [language, mark] of [
    ['en', 'NOT MET (not measured)'],
    ['ja', '未達（未測定）'],
  ] as const) {
    const block = await buildGroundTruthBlock({ ...args, language });
    expect(block).toContain(mark);
    expect(block).toContain('commit the merge first');
    expect(block).not.toContain('✅');
  }
  expect(direct).not.toHaveBeenCalled();
  expect(runAndRecord).not.toHaveBeenCalled();
  // Recorded as failed, so an older pass of the same diff is not reviewed instead.
  expect(record.mock.calls[0]?.[1]).toMatchObject({ ok: false, verdict: 'fail', checks: [] });
});

test('ひな形が文脈に入る', async () => {
  const block = await buildGroundTruthBlock({ ...args, language: 'ja' });
  expect(block).toContain('\n```json:verify-claim\n');
  expect(block).toContain('"runId": "run-1"');
  expect(block).toContain('"sha": "abc123"');
  expect(block).toContain('"tests": {"ran": true, "failed": 0, "passed": 42}');
  expect(block).toContain('"index": 2');
  expect(block).toContain('`# 検証レポート` の見出しの後');
});

test('拒否されたら作れない理由を書く', async () => {
  beginRefuses = true;
  const block = await buildGroundTruthBlock({ ...args, language: 'ja' });
  expect(block).toContain('申告ひな形は作れませんでした');
  expect(block).toContain('自己検証ジョブが拒否された: commit the merge first');
  expect(block).not.toContain('```json:verify-claim');
});

test('ひな形が null なら理由を書く', async () => {
  for (const [job, fails, reason] of [
    [{ ...completedJob, unverifiable: true }, false, 'claimTemplateReason=unverifiable'],
    [null, false, 'ジョブ run-1 の記録が見つからない'],
    [completedJob, true, 'ジョブの参照に失敗した: events down'],
  ] as const) {
    storedJob = job;
    lookupFails = fails;
    const block = await buildGroundTruthBlock({ ...args, language: 'ja' });
    expect(block).toContain(reason);
    expect(block).toContain('RENDERED via-job'); // 実測は残る
    expect(block).not.toContain('```json:verify-claim');
  }
});

test('appends the reuse table to the job-path block', async () => {
  for (const language of ['ja', 'en'] as const) {
    const block = await buildGroundTruthBlock({ ...args, language });
    expect(block).toContain(
      '| test | `/wt` | `bun test --isolate x.test.ts` | passed 42 | run-1 |',
    );
    expect(block.indexOf('| test |')).toBeGreaterThan(block.indexOf('json:verify-claim'));
  }
});

test('adds nothing on the direct-measurement path', async () => {
  beginFails = true;
  const block = await buildGroundTruthBlock(args);
  expect(block).toContain('RENDERED direct');
  expect(block).not.toContain('| run-1 |');
});

test('adds no table when the job ran on code that changed afterwards', async () => {
  storedJob = { ...completedJob, unverifiable: true };
  const block = await buildGroundTruthBlock(args);
  expect(block).not.toContain('| run-1 |');
});

test('adds no table when the code changed after the job finished', async () => {
  currentKey = 'fp-2'; // an edit landed between the job finishing and the block being built
  const block = await buildGroundTruthBlock(args);
  expect(block).toContain('RENDERED via-job');
  expect(block).not.toContain('| run-1 |');
});

test('AC4: the table does not depend on the criteria text or on reading the plan (planForGate is not used for the table)', async () => {
  // Criteria naming a command, a plan that cannot be read and a task row that is gone:
  // the table is the same, because nothing reads any of them.
  const baseline = await buildGroundTruthBlock(args);
  criteriaForGate = ['`node --test` が通る', 'pnpm build が成功する'];
  planText = '# 計画\n\n## 完了条件\n\n- [ ] `npm test` が通る\n';
  planReadFails = true;
  taskReadFails = true;
  const changed = await buildGroundTruthBlock(args);
  expect(changed).toBe(baseline);
  expect(changed).toContain(
    '| test | `/wt` | `bun test --isolate x.test.ts` | passed 42 | run-1 |',
  );
  expect(changed).toMatch(/not in the table[^\n]*you run/i);
});

test('AC4: a command the job did not run is not in the table', async () => {
  storedJob = { ...completedJob, commands: [] };
  const block = await buildGroundTruthBlock(args);
  expect(block).not.toContain('| run-1 |');
});
