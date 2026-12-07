/**
 * verification-job-store — reusing a passing run on identical code
 *
 * The same lint/typecheck/test gate ran up to three times per verify round on
 * unchanged code (before the verifier, the verifier's own run, after save).
 * A passing run is reusable only on the exact same fingerprint and the same
 * verification environment, and never when it failed or was unconfirmed.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

interface StoredEvent {
  eventType: string;
  correlationId?: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}
let store: StoredEvent[] = [];

mock.module('../memory/timeline', () => ({
  appendEvent: async (e: {
    eventType: string;
    correlationId?: string;
    payload?: Record<string, unknown>;
  }) => {
    store.push({
      eventType: e.eventType,
      correlationId: e.correlationId,
      payload: e.payload ?? {},
      createdAt: new Date(),
    });
    return { id: store.length };
  },
  queryEvents: async (o: { correlationId?: string; limit?: number }) => {
    const events = store
      .filter((e) => e.correlationId === o.correlationId)
      .slice()
      .reverse()
      .slice(0, o.limit ?? 50);
    return { events, total: events.length, limit: o.limit ?? 50, offset: 0 };
  },
}));

mock.module('./verification-environment', () => ({
  computeEnvironmentId: async () => 'env-1',
}));

const { recordJobStart, recordJobFinish, findReusablePassingJob, PROCESS_INSTANCE_ID } =
  await import('./verification-job-store');

const KEY = 'key-1';

async function job(
  runId: string,
  opts: {
    key?: string;
    finishKey?: string;
    ok?: boolean;
    unverifiable?: boolean;
    status?: 'completed' | 'failed';
    finish?: boolean;
    environmentId?: string | null;
    check?: Record<string, unknown>;
  },
) {
  await recordJobStart(7, runId, opts.key ?? KEY, { worktreePath: 'C:/wt/7' });
  if (opts.finish === false) return;
  await recordJobFinish(7, runId, {
    status: opts.status ?? 'completed',
    ok: opts.ok ?? true,
    unverifiable: opts.unverifiable ?? false,
    checks: [{ name: 'typecheck', ran: true, ok: true, details: '', ...opts.check }] as never,
    environmentId: opts.environmentId === undefined ? 'env-1' : opts.environmentId,
    summary: 'ok',
    markdown: '# ok',
    fingerprintAtFinish: opts.finishKey ?? opts.key ?? KEY,
    changedFiles: ['a.ts'],
  });
}

beforeEach(() => {
  store = [];
});

describe('findReusablePassingJob', () => {
  test.each([
    {
      name: 'a passing run on the same fingerprint is reused',
      setup: () => job('r1', {}),
      reused: 'r1',
    },
    {
      name: 'a failed verdict is not reused (it may be a flaky test)',
      setup: () => job('r1', { ok: false }),
      reused: null,
    },
    {
      name: 'an unconfirmed run is not reused',
      setup: () => job('r1', { unverifiable: true }),
      reused: null,
    },
    {
      name: 'a crashed run is not reused',
      setup: () => job('r1', { status: 'failed' }),
      reused: null,
    },
    {
      name: 'a still-running job is not reused',
      setup: () => job('r1', { finish: false }),
      reused: null,
    },
    {
      name: 'a different fingerprint is not reused',
      setup: () => job('r1', { key: 'other' }),
      reused: null,
    },
    {
      name: 'code that changed during the run (finish fingerprint differs) is not reused',
      setup: () => job('r1', { finishKey: 'changed' }),
      reused: null,
    },
    {
      name: 'a run measured in a different environment is not reused',
      setup: () => job('r1', { environmentId: 'env-0' }),
      reused: null,
    },
    {
      name: 'a run without an environment id is not reused',
      setup: () => job('r1', { environmentId: null }),
      reused: null,
    },
    {
      name: 'a run with an indeterminate check is not reused',
      setup: () => job('r1', { check: { indeterminate: true } }),
      reused: null,
    },
    {
      name: 'a run with an unverifiable check is not reused',
      setup: () => job('r1', { check: { unverifiable: true } }),
      reused: null,
    },
  ])('$name', async ({ setup, reused }) => {
    await setup();
    const hit = await findReusablePassingJob(7, KEY);
    expect(hit?.runId ?? null).toBe(reused);
  });

  test('a record from before environment ids existed is not reused', async () => {
    store.push({
      eventType: 'verification_job_started',
      correlationId: 'verify-job-7',
      payload: {
        runId: 'old',
        taskId: 7,
        fingerprint: KEY,
        processInstanceId: 'previous-boot',
        startedAt: new Date().toISOString(),
      },
      createdAt: new Date(),
    });
    store.push({
      eventType: 'verification_job_finished',
      correlationId: 'verify-job-7',
      payload: {
        runId: 'old',
        taskId: 7,
        status: 'completed',
        ok: true,
        unverifiable: false,
        fingerprintAtFinish: KEY,
        finishedAt: new Date().toISOString(),
      },
      createdAt: new Date(),
    });
    expect(PROCESS_INSTANCE_ID).not.toBe('previous-boot');
    expect(await findReusablePassingJob(7, KEY)).toBeNull();
  });

  test('returns the newest matching run', async () => {
    await job('r1', {});
    await job('r2', {});
    expect((await findReusablePassingJob(7, KEY))?.runId).toBe('r2');
  });

  test('a null fingerprint never matches', async () => {
    await job('r1', {});
    expect(await findReusablePassingJob(7, null)).toBeNull();
  });
});
