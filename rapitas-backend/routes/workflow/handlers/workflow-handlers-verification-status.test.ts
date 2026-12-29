/**
 * workflow-handlers-verification-status.test
 *
 * Unit tests for the GET verification-job status endpoints: running/
 * completed/failed/interrupted/404, the `latest` alias, and confirmation
 * that the literal string `latest` is never mistaken for a runId.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import type { VerificationJobRecord } from '../../../services/workflow/verification-job-store';

type Found = Promise<VerificationJobRecord | null>;
const getJobByRunIdMock = mock(async (_taskId?: number, _runId?: string): Found => null);
const getLatestJobMock = mock(async (): Promise<VerificationJobRecord | null> => null);

mock.module('../../../services/workflow/verification-job-store', () => ({
  getJobByRunId: getJobByRunIdMock,
  getLatestJob: getLatestJobMock,
}));

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: mock(() => {}), warn: mock(() => {}), debug: mock(() => {}) }),
}));

const { handleRunVerificationStatus, handleRunVerificationLatest } =
  await import('./workflow-handlers-verification-status');

function statusCtx(taskId: string, runId: string) {
  return { params: { taskId, runId }, set: {} as { status?: number | string } };
}
function latestCtx(taskId: string) {
  return { params: { taskId }, set: {} as { status?: number | string } };
}

beforeEach(() => {
  getJobByRunIdMock.mockClear();
  getLatestJobMock.mockClear();
  getJobByRunIdMock.mockImplementation(async () => null);
  getLatestJobMock.mockImplementation(async () => null);
});

describe('handleRunVerificationStatus', () => {
  it('preserves actual command exit codes independently of the gate verdict', async () => {
    const commands = [
      {
        command: 'bun test',
        cwd: '/worktree/backend',
        exitCode: 23,
        signal: null,
        status: 'exited' as const,
      },
    ];
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'evidence',
      taskId: 7,
      status: 'completed',
      startedAt: '2026-09-08T00:00:00.000Z',
      ok: true,
      operation: 'POST /workflow/tasks/7/run-verification',
      worktreePath: '/worktree',
      revision: 'abc123',
      commands,
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'evidence'));
    expect(res).toMatchObject({
      ok: true,
      worktreePath: '/worktree',
      revision: 'abc123',
      commands,
    });
    expect(res).not.toHaveProperty('exitCode');
  });
  it('running: startedAt を含めて返す', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'r1',
      taskId: 7,
      status: 'running',
      startedAt: '2026-09-08T00:00:00.000Z',
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'r1'));
    expect(res).toMatchObject({
      success: true,
      status: 'running',
      startedAt: '2026-09-08T00:00:00.000Z',
    });
  });

  it('completed: ok/unverifiable/checks/markdown を含めて返す', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'r2',
      taskId: 7,
      status: 'completed',
      startedAt: '2026-09-08T00:00:00.000Z',
      finishedAt: '2026-09-08T00:02:00.000Z',
      ok: true,
      unverifiable: false,
      checks: [{ name: 'lint', ran: true, ok: true, errorCount: 0, details: '' }],
      summary: 'all green',
      markdown: '# ok',
      durationMs: 120_000,
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'r2'));
    expect(res).toMatchObject({
      success: true,
      status: 'completed',
      ok: true,
      unverifiable: false,
      summary: 'all green',
      markdown: '# ok',
      durationMs: 120_000,
    });
  });

  it('completed: checks[test].passedCount をそのまま公開する（検証役の転記元、task 1542）', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'r2p',
      taskId: 7,
      status: 'completed',
      startedAt: '2026-09-08T00:00:00.000Z',
      finishedAt: '2026-09-08T00:02:00.000Z',
      ok: true,
      checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42, details: '' }],
      revision: 'abc',
    }));
    const res = (await handleRunVerificationStatus(statusCtx('7', 'r2p'))) as {
      checks: Array<{ passedCount?: number }>;
    };
    expect(res.checks[0].passedCount).toBe(42);
  });

  it('failed: error を含めて返す', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'r3',
      taskId: 7,
      status: 'failed',
      startedAt: '2026-09-08T00:00:00.000Z',
      finishedAt: '2026-09-08T00:01:00.000Z',
      error: 'gate threw',
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'r3'));
    expect(res).toMatchObject({ success: true, status: 'failed', error: 'gate threw' });
  });

  it('interrupted: note を含めて返す', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      runId: 'r4',
      taskId: 7,
      status: 'interrupted',
      startedAt: '2026-09-08T00:00:00.000Z',
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'r4'));
    expect(res).toMatchObject({ success: true, status: 'interrupted' });
    expect((res as { note?: string }).note).toBeTruthy();
  });

  it('存在しない runId は404を返す', async () => {
    const ctx = statusCtx('7', 'no-such-run');
    const res = await handleRunVerificationStatus(ctx);
    expect(ctx.set.status).toBe(404);
    expect(res).toMatchObject({ success: false });
  });

  it('不正な taskId は400を返す', async () => {
    const ctx = statusCtx('abc', 'r1');
    const res = await handleRunVerificationStatus(ctx);
    expect(ctx.set.status).toBe(400);
    expect(res).toMatchObject({ success: false });
  });

  it('runId が "latest" のときは getLatestJob に委譲し getJobByRunId は呼ばない', async () => {
    getLatestJobMock.mockImplementation(async () => ({
      runId: 'r-latest',
      taskId: 7,
      status: 'running',
      startedAt: '2026-09-08T00:00:00.000Z',
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'latest'));
    expect(res).toMatchObject({ success: true, runId: 'r-latest' });
    expect(getLatestJobMock).toHaveBeenCalledTimes(1);
    expect(getJobByRunIdMock).not.toHaveBeenCalled();
  });
});

describe('handleRunVerificationLatest', () => {
  it('最新ジョブを返す', async () => {
    getLatestJobMock.mockImplementation(async () => ({
      runId: 'r5',
      taskId: 9,
      status: 'completed',
      startedAt: '2026-09-08T00:00:00.000Z',
      finishedAt: '2026-09-08T00:02:00.000Z',
      ok: true,
    }));
    const res = await handleRunVerificationLatest(latestCtx('9'));
    expect(res).toMatchObject({ success: true, runId: 'r5', status: 'completed', ok: true });
  });

  it('ジョブが無ければ404を返す（新規検証は起動しない）', async () => {
    const ctx = latestCtx('9');
    const res = await handleRunVerificationLatest(ctx);
    expect(ctx.set.status).toBe(404);
    expect(res).toMatchObject({ success: false });
  });
});

// Task 1583 F6: the verifier reads why a run is unconfirmed and the gate's own
// verdict from the API, not only from the handoff.
describe('completed carries the unconfirmed reason and the machine-check verdict (task 1583)', () => {
  const base = {
    runId: 'r9',
    taskId: 7,
    status: 'completed' as const,
    startedAt: '2026-11-29T00:00:00.000Z',
    finishedAt: '2026-11-29T00:01:00.000Z',
    ok: false,
    unverifiable: true,
  };

  it('returns unverifiableReason, machineChecksOk and failedCheckNames as recorded', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      ...base,
      unverifiableReason: 'fingerprint_unavailable',
      machineChecksOk: false,
      failedCheckNames: ['lint'],
    }));
    const res = await handleRunVerificationStatus(statusCtx('7', 'r9'));
    expect(res).toMatchObject({
      status: 'completed',
      unverifiableReason: 'fingerprint_unavailable',
      machineChecksOk: false,
      failedCheckNames: ['lint'],
    });
  });

  it('a record without them (written before task 1583) does not invent them', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({ ...base }));
    const res = JSON.parse(JSON.stringify(await handleRunVerificationStatus(statusCtx('7', 'r9'))));
    for (const key of ['unverifiableReason', 'machineChecksOk', 'failedCheckNames'])
      expect(Object.keys(res)).not.toContain(key);
  });

  it('failed responses are unchanged (no verdict fields)', async () => {
    getJobByRunIdMock.mockImplementation(async () => ({
      ...base,
      status: 'failed' as const,
      error: 'boom',
      machineChecksOk: false,
    }));
    const res = JSON.parse(JSON.stringify(await handleRunVerificationStatus(statusCtx('7', 'r9'))));
    expect(Object.keys(res)).not.toContain('machineChecksOk');
  });
});

describe('completed carries a prefilled claim template (task 1794)', () => {
  const measured: VerificationJobRecord = {
    runId: 'r-t',
    taskId: 7,
    status: 'completed',
    startedAt: '2026-12-08T00:00:00.000Z',
    ok: true,
    revision: 'abc123',
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42, details: '' }],
    acceptanceCriteria: ['a'],
  };
  const get = async (record: VerificationJobRecord) => {
    getJobByRunIdMock.mockImplementation(async () => record);
    const res = await handleRunVerificationStatus(statusCtx('7', record.runId));
    return res as { claimTemplate?: string | null };
  };

  it('completed job returns claimTemplate matching the measured job via runId and latest', async () => {
    getLatestJobMock.mockImplementation(async () => measured);
    const byId = (await get(measured)).claimTemplate ?? '';
    const latest = await handleRunVerificationLatest(latestCtx('7'));
    expect((latest as { claimTemplate?: string }).claimTemplate).toBe(byId);
    expect(JSON.parse(byId.split('\n').slice(1, -1).join('\n'))).toMatchObject({
      runId: 'r-t',
      sha: 'abc123',
      tests: { ran: true, failed: 0, passed: 42 },
      criteria: [{ index: 1, status: '', evidence: '' }],
    });
  });

  it('unverifiable returns claimTemplate null; running and failed responses carry no key', async () => {
    const res = await get({ ...measured, ok: false, unverifiable: true });
    expect(res).toMatchObject({ claimTemplate: null, claimTemplateReason: 'unverifiable' });
    for (const status of ['running', 'failed', 'interrupted'] as const)
      expect(Object.keys(await get({ ...measured, status }))).not.toContain('claimTemplate');
  });

  it('reused job resolves criteria from the earlier run', async () => {
    getJobByRunIdMock.mockImplementation(async (_taskId, runId) =>
      runId === 'r-new'
        ? { ...measured, runId, acceptanceCriteria: undefined, reusedFromRunId: 'r-t' }
        : measured,
    );
    const res = await handleRunVerificationStatus(statusCtx('7', 'r-new'));
    expect((res as { claimTemplate?: string }).claimTemplate).toContain('"runId": "r-new"');
    expect(getJobByRunIdMock).toHaveBeenLastCalledWith(7, 'r-t');
  });
});

// Task 2153: GET ?waitSeconds=N holds the answer until the job ends, so the
// agent spends one turn per wait instead of one per 10 seconds.
describe('waitSeconds (task 2153)', () => {
  const startedAt = '2026-12-21T00:00:00.000Z';
  const runningJob = { runId: 'w1', taskId: 7, status: 'running' as const, startedAt };
  const completedJob = {
    ...runningJob,
    status: 'completed' as const,
    ok: true,
    finishedAt: '2026-12-21T00:01:00.000Z',
  };

  function clock() {
    let t = 0;
    return {
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
      elapsed: () => t,
    };
  }
  const withQuery = (taskId: string, runId: string, waitSeconds?: string | string[]) => ({
    ...statusCtx(taskId, runId),
    query: waitSeconds === undefined ? {} : { waitSeconds },
  });

  /** The job reads as running for the first `n` lookups, then as `final`. */
  function endsAfter(n: number, final: VerificationJobRecord) {
    let calls = 0;
    getJobByRunIdMock.mockImplementation(async () => (++calls > n ? final : runningJob));
    return () => calls;
  }

  it('returns immediately when waitSeconds is absent', async () => {
    getJobByRunIdMock.mockImplementation(async () => runningJob);
    const c = clock();
    const res = await handleRunVerificationStatus(withQuery('7', 'w1'), c);
    expect(res).toMatchObject({ status: 'running' });
    expect(c.elapsed()).toBe(0);
    expect(getJobByRunIdMock).toHaveBeenCalledTimes(1);
  });

  it('returns completed before the deadline when the job finishes while waiting', async () => {
    endsAfter(3, completedJob);
    const c = clock();
    const res = await handleRunVerificationStatus(withQuery('7', 'w1', '90'), c);
    expect(res).toMatchObject({ status: 'completed', ok: true, success: true });
    expect(c.elapsed()).toBeLessThan(90_000);
    expect(c.elapsed()).toBe(3000);
  });

  it('returns failed and interrupted as soon as they appear', async () => {
    for (const status of ['failed', 'interrupted'] as const) {
      endsAfter(1, { ...runningJob, status });
      const c = clock();
      const res = await handleRunVerificationStatus(withQuery('7', 'w1', '60'), c);
      expect(res).toMatchObject({ status });
      expect(c.elapsed()).toBe(1000);
    }
  });

  it('returns running after the deadline, in the same shape as without waiting', async () => {
    getJobByRunIdMock.mockImplementation(async () => runningJob);
    const c = clock();
    const waited = await handleRunVerificationStatus(withQuery('7', 'w1', '4'), c);
    const plain = await handleRunVerificationStatus(statusCtx('7', 'w1'));
    expect(c.elapsed()).toBe(4000);
    expect(waited).toEqual(plain);
  });

  it('does not sleep when the job already ended', async () => {
    getJobByRunIdMock.mockImplementation(async () => completedJob);
    const c = clock();
    const res = await handleRunVerificationStatus(withQuery('7', 'w1', '90'), c);
    expect(res).toMatchObject({ status: 'completed' });
    expect(c.elapsed()).toBe(0);
  });

  it('clamps values above 100 and ignores 0, negative and non-numeric values', async () => {
    getJobByRunIdMock.mockImplementation(async () => runningJob);
    const big = clock();
    await handleRunVerificationStatus(withQuery('7', 'w1', '101'), big);
    expect(big.elapsed()).toBe(100_000);
    for (const raw of ['0', '-3', 'abc', '']) {
      const c = clock();
      await handleRunVerificationStatus(withQuery('7', 'w1', raw), c);
      expect(c.elapsed()).toBe(0);
    }
  });

  it('returns 404 without waiting for an unknown runId', async () => {
    const c = clock();
    const ctx = withQuery('7', 'nope', '90');
    const res = await handleRunVerificationStatus(ctx, c);
    expect(ctx.set.status).toBe(404);
    expect(res).toMatchObject({ success: false });
    expect(c.elapsed()).toBe(0);
  });

  it('returns 500 when a poll fails', async () => {
    let calls = 0;
    getJobByRunIdMock.mockImplementation(async () => {
      if (++calls > 1) throw new Error('db down');
      return runningJob;
    });
    const ctx = withQuery('7', 'w1', '30');
    const res = await handleRunVerificationStatus(ctx, clock());
    expect(ctx.set.status).toBe(500);
    expect(res).toMatchObject({ success: false });
  });

  it('latest waits for the run it started with, not a newer one', async () => {
    getLatestJobMock.mockImplementation(async () => runningJob);
    let calls = 0;
    getJobByRunIdMock.mockImplementation(async (_t, runId) => {
      calls++;
      return runId === 'w1' && calls >= 2 ? completedJob : runningJob;
    });
    const c = clock();
    const ctx = { ...latestCtx('7'), query: { waitSeconds: '30' } };
    const res = await handleRunVerificationLatest(ctx, c);
    expect(res).toMatchObject({ runId: 'w1', status: 'completed' });
    expect(getLatestJobMock).toHaveBeenCalledTimes(1);
    expect(getJobByRunIdMock).toHaveBeenCalledWith(7, 'w1');
  });

  it('latest returns running after the deadline and 404 without waiting when empty', async () => {
    getLatestJobMock.mockImplementation(async () => runningJob);
    getJobByRunIdMock.mockImplementation(async () => runningJob);
    const c = clock();
    const res = await handleRunVerificationLatest(
      { ...latestCtx('7'), query: { waitSeconds: '3' } },
      c,
    );
    expect(res).toMatchObject({ status: 'running' });
    expect(c.elapsed()).toBe(3000);

    getLatestJobMock.mockImplementation(async () => null);
    const c2 = clock();
    const ctx = { ...latestCtx('7'), query: { waitSeconds: '3' } };
    await handleRunVerificationLatest(ctx, c2);
    expect(ctx.set.status).toBe(404);
    expect(c2.elapsed()).toBe(0);
  });

  it('status handler waits through the route handler entry', async () => {
    getLatestJobMock.mockImplementation(async () => runningJob);
    endsAfter(2, completedJob);
    const c = clock();
    const res = await handleRunVerificationStatus(withQuery('7', 'latest', '30'), c);
    expect(res).toMatchObject({ status: 'completed' });
  });

  it('a repeated waitSeconds uses the first value', async () => {
    getJobByRunIdMock.mockImplementation(async () => runningJob);
    const c = clock();
    await handleRunVerificationStatus(withQuery('7', 'w1', ['2', '50']), c);
    expect(c.elapsed()).toBe(2000);
  });
});
