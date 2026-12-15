/**
 * verification-gate-reuse tests (task 1829)
 *
 * The post-verify.md gate adopts an earlier passing run on identical code
 * instead of calling runAutomatedVerification, and runs it as before in every
 * other case.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const mockPrisma = {
  $transaction: (fn: (tx: unknown) => unknown): unknown => fn(mockPrisma),
  workflowTransition: { create: mock(() => Promise.resolve({})) },
  task: {
    update: mock(() => Promise.resolve({})),
    findUnique: mock(() => Promise.resolve({ updatedAt: new Date(0) })),
  },
  agentSession: { update: mock(() => Promise.resolve({})) },
  agentExecutionConfig: { findUnique: mock(() => Promise.resolve(null)) },
};

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../config/logger', () => {
  const stub = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { createLogger: () => stub, logger: stub };
});

const PASS_RESULT = {
  ok: true,
  verdict: 'pass' as const,
  changedFiles: ['src/ok.ts'],
  checks: [{ name: 'lint', ran: true, ok: true, errorCount: 0, details: '' }],
  summary: 'verification passed',
};
const FAIL_RESULT = {
  ok: false,
  verdict: 'fail' as const,
  changedFiles: ['src/broken.ts'],
  checks: [{ name: 'typecheck', ran: true, ok: false, errorCount: 1, details: 'TS2322' }],
  summary: '1 new typecheck error',
};

const runAutomatedVerification = mock(async (): Promise<unknown> => PASS_RESULT);
mock.module('../../services/agents/verification/automated-verifier', () => ({
  runAutomatedVerification,
  renderVerificationMarkdown: (r: { summary: string }) => `# Verification\n\n${r.summary}`,
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));

const realConcerns = await import('../../services/memory/concern-backlog-service');
mock.module('../../services/memory/concern-backlog-service', () => ({
  ...realConcerns,
  submitConcern: mock(() => Promise.resolve(1)),
}));

const realFileUtils = await import('../../services/workflow/workflow-file-utils');
let planText: string | null = null;
mock.module('../../services/workflow/workflow-file-utils', () => ({
  ...realFileUtils,
  readWorkflowFile: mock(async () => planText),
}));

const earlierRun = {
  runId: 'run-earlier-1',
  ok: true,
  checks: PASS_RESULT.checks,
  changedFiles: PASS_RESULT.changedFiles,
  summary: PASS_RESULT.summary,
};
const findReusablePassingJob = mock(async (..._a: unknown[]): Promise<unknown> => earlierRun);
mock.module('../../services/workflow/verification-job-store', () => ({ findReusablePassingJob }));
const buildCacheInputs = mock(async (..._a: unknown[]): Promise<unknown> => ({}));
const computeVerificationCacheKey = mock(
  async (..._a: unknown[]): Promise<string | null> => 'fp-1',
);
mock.module('../../services/workflow/verification-cache-key', () => ({
  buildCacheInputs,
  computeVerificationCacheKey,
}));

const { runVerificationGate } =
  await import('../../services/agents/verification/verification-gate');
const { acquireMeasurement, inflightLimits } =
  await import('../../services/workflow/verification-job-inflight');

const WT = 'C:\\repo\\app\\.worktrees\\task-1';
const PROTECTED_TEST = 'rapitas-backend/services/agents/verification/foo.test.ts';

beforeEach(() => {
  runAutomatedVerification.mockReset();
  runAutomatedVerification.mockResolvedValue(PASS_RESULT);
  findReusablePassingJob.mockReset();
  findReusablePassingJob.mockResolvedValue(earlierRun);
  buildCacheInputs.mockReset();
  planText = '# plan\n- `rapitas-backend/a.ts`';
  // The fingerprint side re-reads the same plan the gate loaded (F3 compares them).
  buildCacheInputs.mockResolvedValue({ planContent: planText });
  computeVerificationCacheKey.mockReset();
  computeVerificationCacheKey.mockResolvedValue('fp-1');
  planText = '# plan\n- `rapitas-backend/a.ts`';
  mockPrisma.task.update.mockResolvedValue({});
  mockPrisma.agentSession.update.mockResolvedValue({});
  mockPrisma.agentExecutionConfig.findUnique.mockResolvedValue(null);
  mockPrisma.task.findUnique.mockResolvedValue({
    updatedAt: new Date(0),
    title: 't',
    description: '',
    goals: null,
    constraints: null,
    acceptanceCriteria: null,
  });
});

describe('runVerificationGate reuse', () => {
  test('uses the earlier passing run and does not run the verifier (AC1)', async () => {
    const outcome = await runVerificationGate(1, WT, 10);

    expect(runAutomatedVerification).not.toHaveBeenCalled();
    expect(findReusablePassingJob).toHaveBeenCalledWith(1, 'fp-1');
    expect(outcome.ok).toBe(true);
    expect(outcome.reusedFromRunId).toBe('run-earlier-1');
    expect(mockPrisma.task.update).not.toHaveBeenCalled();
  });

  test('reports the same ok, verdict and failed checks as a fresh run (AC3)', async () => {
    const reused = await runVerificationGate(1, WT);
    findReusablePassingJob.mockResolvedValue(null);
    const fresh = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(fresh.reusedFromRunId).toBeUndefined();
    expect(reused.ok).toBe(fresh.ok);
    expect(reused.verdict).toBe(fresh.verdict);
    const failed = (o: typeof fresh): string[] =>
      (o.result?.checks ?? []).filter((c) => !c.ok).map((c) => c.name);
    expect(failed(reused)).toEqual(failed(fresh));
    expect(reused.result?.changedFiles).toEqual(fresh.result?.changedFiles);
    expect(reused.result?.summary).toBe(fresh.result?.summary);
  });

  type Row = { name: string; arrange: () => void };
  const rows: Row[] = [
    {
      name: 'fingerprint differs (no matching earlier run)',
      arrange: () => findReusablePassingJob.mockResolvedValue(null),
    },
    {
      name: 'fingerprint cannot be computed (null)',
      arrange: () => computeVerificationCacheKey.mockResolvedValue(null),
    },
    {
      name: 'cache inputs cannot be built',
      arrange: () => buildCacheInputs.mockRejectedValue(new Error('inputs unavailable')),
    },
    {
      name: 'store read throws',
      arrange: () => findReusablePassingJob.mockRejectedValue(new Error('db down')),
    },
    {
      name: 'earlier run has no checks (not a usable pass)',
      arrange: () => findReusablePassingJob.mockResolvedValue({ runId: 'x', checks: undefined }),
    },
    {
      name: 'the store returns a failed earlier run (ok:false)',
      arrange: () =>
        findReusablePassingJob.mockResolvedValue({ ...earlierRun, ok: false, runId: 'run-failed' }),
    },
    {
      name: 'the store returns an unverifiable earlier run',
      arrange: () =>
        findReusablePassingJob.mockResolvedValue({ ...earlierRun, ok: true, unverifiable: true }),
    },
    {
      name: 'no plan and a non-empty tamper allowlist',
      arrange: () => {
        planText = null;
        mockPrisma.task.findUnique.mockResolvedValue({
          updatedAt: new Date(0),
          title: 't',
          description: `Edit \`${PROTECTED_TEST}\``,
          goals: null,
          constraints: null,
          acceptanceCriteria: null,
        });
      },
    },
  ];

  for (const row of rows) {
    test(`runs the verifier when: ${row.name} (AC2)`, async () => {
      row.arrange();
      const outcome = await runVerificationGate(1, WT);

      expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
      expect(outcome.reusedFromRunId).toBeUndefined();
      expect(outcome.ok).toBe(true);
    });
  }

  test('a failed earlier run is never reused: the failure blocks as before (AC2)', async () => {
    // The store only returns passing runs, so a failed earlier run shows up as "no match".
    findReusablePassingJob.mockResolvedValue(null);
    runAutomatedVerification.mockResolvedValue(FAIL_RESULT);

    const outcome = await runVerificationGate(1, WT, 10);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.verdict).toBe('fail');
    expect(mockPrisma.task.update).toHaveBeenCalledTimes(1);
  });

  test('an empty allowlist with no plan still reuses (boundary)', async () => {
    planText = null;
    buildCacheInputs.mockResolvedValue({});
    const outcome = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).not.toHaveBeenCalled();
    expect(outcome.reusedFromRunId).toBe('run-earlier-1');
  });
});

describe('runVerificationGate reuse: F1/F2/F3 regressions', () => {
  const scopeNg = { name: 'scope', ran: true, ok: false, errorCount: 1, details: 'advisory' };
  const indeterminate = {
    name: 'test',
    ran: true,
    ok: true,
    errorCount: 0,
    details: '',
    indeterminate: true,
  };

  test('reuses an ok run even when a scope advisory check failed (F1)', async () => {
    findReusablePassingJob.mockResolvedValue({
      ...earlierRun,
      checks: [...PASS_RESULT.checks, scopeNg],
    });
    const outcome = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).not.toHaveBeenCalled();
    expect(outcome.reusedFromRunId).toBe('run-earlier-1');
    expect(outcome.ok).toBe(true);
  });

  test('runs the verifier when an earlier check is indeterminate (F2)', async () => {
    findReusablePassingJob.mockResolvedValue({
      ...earlierRun,
      checks: [...PASS_RESULT.checks, indeterminate],
    });
    runAutomatedVerification.mockResolvedValue({
      ...PASS_RESULT,
      verdict: 'unknown',
      checks: [...PASS_RESULT.checks, indeterminate],
    });
    const outcome = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(outcome.reusedFromRunId).toBeUndefined();
    expect(outcome.verdict).toBe('unknown');
  });

  test('runs the verifier when the earlier run recorded a non-pass verdict (F2)', async () => {
    findReusablePassingJob.mockResolvedValue({ ...earlierRun, verdict: 'unknown' });
    await runVerificationGate(1, WT);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
  });

  for (const withIndeterminate of [false, true]) {
    test(`reuse and fresh run report the same verdict triple, indeterminate=${withIndeterminate} (F2)`, async () => {
      const checks = withIndeterminate
        ? [...PASS_RESULT.checks, indeterminate]
        : PASS_RESULT.checks;
      findReusablePassingJob.mockResolvedValue({ ...earlierRun, checks });
      const fresh = {
        ...PASS_RESULT,
        verdict: withIndeterminate ? ('unknown' as const) : ('pass' as const),
        checks,
      };
      runAutomatedVerification.mockResolvedValue(fresh);
      const viaGate = await runVerificationGate(1, WT);
      findReusablePassingJob.mockResolvedValue(null);
      const direct = await runVerificationGate(1, WT);

      const triple = (o: typeof direct): unknown => [
        o.ok,
        o.verdict,
        (o.result?.checks ?? []).filter((c) => !c.ok).map((c) => c.name),
      ];
      expect(triple(viaGate)).toEqual(triple(direct));
    });
  }

  test('runs the verifier when gate plan is null but cache plan exists (F3)', async () => {
    planText = null;
    buildCacheInputs.mockResolvedValue({ planContent: '# approved plan' });
    const outcome = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(outcome.reusedFromRunId).toBeUndefined();
  });

  test('runs the verifier when plans differ (F3)', async () => {
    buildCacheInputs.mockResolvedValue({ planContent: '# a different plan' });
    await runVerificationGate(1, WT);

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
  });

  test('reuses when plans match (F3)', async () => {
    const outcome = await runVerificationGate(1, WT);

    expect(runAutomatedVerification).not.toHaveBeenCalled();
    expect(outcome.reusedFromRunId).toBe('run-earlier-1');
  });
});

describe('runVerificationGate waits for a running measurement (task 1848)', () => {
  /**
   * Resolves once the gate has fingerprinted the code and run on as far as it
   * can: without the wait it would have queried the store by then.
   */
  async function fingerprinted(): Promise<void> {
    while (computeVerificationCacheKey.mock.calls.length === 0) await Bun.sleep(1);
    await Bun.sleep(0);
  }

  /** Registers a measurement as running, the way the job runner does. */
  async function running(key: string): Promise<() => void> {
    const { lease } = await acquireMeasurement(1, key);
    return () => lease!.release();
  }

  test('gate waits for a running measurement and adopts a pass', async () => {
    const finish = await running('fp-1');
    findReusablePassingJob.mockResolvedValue(null);
    const gate = runVerificationGate(1, WT);
    await fingerprinted();
    expect(findReusablePassingJob).not.toHaveBeenCalled();
    findReusablePassingJob.mockResolvedValue(earlierRun);
    finish();

    expect((await gate).reusedFromRunId).toBe('run-earlier-1');
    expect(runAutomatedVerification).not.toHaveBeenCalled();
  });

  test('gate runs itself after a running failure', async () => {
    const finish = await running('fp-1');
    findReusablePassingJob.mockResolvedValue(null);
    const gate = runVerificationGate(1, WT);
    await fingerprinted();
    expect(runAutomatedVerification).not.toHaveBeenCalled();
    finish();

    expect((await gate).reusedFromRunId).toBeUndefined();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
  });

  test('gate runs itself past the wait limit', async () => {
    const waitMs = inflightLimits.waitMs;
    const finish = await running('fp-1');
    findReusablePassingJob.mockResolvedValue(null);
    inflightLimits.waitMs = 5;
    try {
      await runVerificationGate(1, WT);
      expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    } finally {
      inflightLimits.waitMs = waitMs;
      finish();
    }
  });

  test('gate recomputes key after waiting', async () => {
    const finish = await running('fp-1');
    const gate = runVerificationGate(1, WT);
    await fingerprinted();
    computeVerificationCacheKey.mockResolvedValue('fp-2');
    finish();
    await gate;

    expect(findReusablePassingJob).toHaveBeenCalledWith(1, 'fp-2');
    expect(findReusablePassingJob).not.toHaveBeenCalledWith(1, 'fp-1');
  });
});
