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

const {
  recordJobStart,
  recordJobFinish,
  findReusablePassingJob,
  findReusableTimeoutFailure,
  PROCESS_INSTANCE_ID,
} = await import('./verification-job-store');

const KEY = 'key-1';
const CONTEXT = { operation: 'test', worktreePath: 'C:/wt/7', revision: null };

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
    environmentParts?: Record<string, string>;
    check?: Record<string, unknown>;
  },
) {
  await recordJobStart(7, runId, opts.key ?? KEY, CONTEXT);
  if (opts.finish === false) return;
  await recordJobFinish(7, runId, {
    status: opts.status ?? 'completed',
    ok: opts.ok ?? true,
    unverifiable: opts.unverifiable ?? false,
    checks: [{ name: 'typecheck', ran: true, ok: true, details: '', ...opts.check }] as never,
    environmentId: opts.environmentId === undefined ? 'env-1' : opts.environmentId,
    environmentParts: opts.environmentParts,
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

const NAMES = ['dependencies', 'code', 'env', 'settings', 'base', 'tools'];
const parts = (changed: string[] = []) =>
  Object.fromEntries(NAMES.map((n) => [n, changed.includes(n) ? `${n}-2` : `${n}-1`]));
/** An environment getter like environmentIdOnce's, with its component hashes. */
function environmentNow(id: string, now: Record<string, string> | null) {
  const getter = Object.assign(async () => id, { parts: async () => now });
  return getter;
}

describe('naming the component behind a refused reuse (task 1886)', () => {
  const reports: Array<{ runId: string; differing: string[] }> = [];
  const report = (m: { runId: string; differing: string[] }) => reports.push(m);
  beforeEach(() => {
    reports.length = 0;
  });

  test('one differing component is named and the pass is not reused', async () => {
    await job('r1', { environmentId: 'env-0', environmentParts: parts() });
    const hit = await findReusablePassingJob(
      7,
      KEY,
      environmentNow('env-1', parts(['base'])),
      report,
    );
    expect(hit).toBeNull();
    expect(reports).toEqual([{ runId: 'r1', differing: ['base'] }]);
  });

  test('reuses when every component matches', async () => {
    await job('r1', { environmentParts: parts() });
    const hit = await findReusablePassingJob(7, KEY, environmentNow('env-1', parts()), report);
    expect(hit?.runId).toBe('r1');
    expect(reports).toEqual([]);
  });

  test('keeps the old decision for a record without environmentParts', async () => {
    await job('r1', { environmentId: 'env-0' });
    expect(
      await findReusablePassingJob(7, KEY, environmentNow('env-1', parts()), report),
    ).toBeNull();
    await job('r2', {});
    expect(
      (await findReusablePassingJob(7, KEY, environmentNow('env-1', parts()), report))?.runId,
    ).toBe('r2');
    expect(reports).toEqual([]);
  });

  test('compares against the newest qualifying pass only', async () => {
    await job('r1', { environmentId: 'env-0', environmentParts: parts(['tools']) });
    await job('r2', { environmentId: 'env-0', environmentParts: parts(['code']) });
    await findReusablePassingJob(7, KEY, environmentNow('env-1', parts()), report);
    expect(reports).toEqual([{ runId: 'r2', differing: ['code'] }]);
  });

  test('carries the component ids into a reused record', async () => {
    await job('r1', { environmentParts: parts() });
    const hit = await findReusablePassingJob(7, KEY, environmentNow('env-1', parts()));
    expect(hit?.environmentParts).toEqual(parts());
  });

  test('reports the differing component for a timeout failure too', async () => {
    await recordJobStart(7, 't1', KEY, CONTEXT);
    await recordJobFinish(7, 't1', {
      status: 'completed',
      ok: false,
      unverifiable: false,
      checks: [
        { name: 'test', ran: true, ok: false, details: 'timed out', errorCount: 1 },
      ] as never,
      environmentId: 'env-0',
      environmentParts: parts(),
      fingerprintAtFinish: KEY,
      commands: [{ check: 'test', command: 'bun test', timedOut: true }] as never,
    });
    const hit = await findReusableTimeoutFailure(
      7,
      KEY,
      environmentNow('env-1', parts(['env'])),
      report,
    );
    expect(hit).toBeNull();
    expect(reports).toEqual([{ runId: 't1', differing: ['env'] }]);
    const same = await findReusableTimeoutFailure(7, KEY, environmentNow('env-0', parts()));
    expect(same?.runId).toBe('t1');
  });

  test('a failing diagnostic does not hide an older pass that matches', async () => {
    await job('r0', { environmentParts: parts() });
    await job('r1', { environmentId: 'env-0', environmentParts: parts() });
    const broken = Object.assign(async () => 'env-1', {
      parts: async () => {
        throw new Error('probe failed');
      },
    });
    expect((await findReusablePassingJob(7, KEY, broken, report))?.runId).toBe('r0');
  });

  test.each([
    {
      name: 'B,A with answers A,B',
      saved: ['env-B', 'env-A'],
      answers: ['env-A', 'env-B'],
      reused: 's0',
    },
    {
      name: 'B,C with answers A,C',
      saved: ['env-B', 'env-C'],
      answers: ['env-A', 'env-C'],
      reused: null,
    },
    {
      name: 'null first, then an older id',
      saved: ['env-B', 'env-A'],
      answers: [null, 'env-A'],
      reused: null,
    },
  ])('asks the injected getter once per search: $name', async ({ saved, answers, reused }) => {
    // saved lists newest first; jobs are written oldest first.
    for (const [i, id] of [...saved].reverse().entries()) await job(`s${i}`, { environmentId: id });
    let calls = 0;
    const getter = Object.assign(async () => answers[calls++] ?? null, {
      parts: async () => null,
    });
    expect((await findReusablePassingJob(7, KEY, getter))?.runId ?? null).toBe(reused);
    expect(calls).toBe(1);
  });
});
