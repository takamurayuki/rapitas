/**
 * verification-job-runner — reuse a failure caused only by time limits (task 1860)
 *
 * Preparation, the verifier's self-verification and the retry all go through
 * runVerificationGateAndRecord. The store is real over an in-memory timeline, and
 * the gate measures with the real testProject and triage (form F3: the node run is
 * cut off, the triage re-run passes, the count is unreadable).
 */
import { afterAll, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import {
  NODE_TEST,
  fake,
  project,
  realSetTimeout,
  triageGit,
} from './verification-timeout.test-harness';

interface Event {
  eventType: string;
  correlationId: string;
  payload: Record<string, unknown>;
}
let events: Event[] = [];
mock.module('../memory/timeline', () => ({
  appendEvent: async (event: Event) => void events.push(structuredClone(event)),
  queryEvents: async ({ correlationId }: { correlationId: string }) => ({
    events: events.filter((e) => e.correlationId === correlationId),
  }),
}));

let code = 'code-1';
let environment = 'env-1';
mock.module('./verification-cache-key', () => ({
  buildCacheInputs: async () => ({}),
  computeVerificationCacheKey: async () => code,
}));
mock.module('./verification-environment', () => ({
  computeEnvironmentId: async () => environment,
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  runSelfReviewForJob: async () => undefined,
}));
mock.module('./verification-job-begin', () => ({
  safeMark: () => {},
  beginVerificationRun: async () => ({}),
}));

const dir = project('reuse', { 'a.test.cjs': NODE_TEST });
let measurements = 0;
const gate = mock(async () => {
  measurements++;
  const { testProject } = await import('../agents/verification/verifier-project-typecheck-test');
  const { mergeChecks } = await import('../agents/verification/verifier-project-lint');
  const { timeCheck } = await import('../agents/verification/check-timing');
  let runs = 0;
  fake.behave = (line) => triageGit(dir, line, []) ?? (++runs === 1 ? 'hang' : { code: 0 });
  const part = await timeCheck('test', () => testProject(dir, dir, ['a.test.cjs']));
  await new Promise((resolve) => realSetTimeout(resolve, 30));
  const check = mergeChecks('test', [part!]);
  return {
    ok: check.ok,
    verdict: check.ok ? 'pass' : 'fail',
    checks: [check],
    changedFiles: ['a.test.cjs'],
    summary: 'measured',
  };
});
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: gate,
  renderVerificationMarkdown: () => '# measured',
}));

const store = await import('./verification-job-store');
const { runVerificationGateAndRecord } = await import('./verification-job-runner');

const TASK = 1860;
const MIN = 60_000;
const EPOCH = Date.parse('2026-12-07T23:00:09.000Z');
let runNumber = 0;

const at = (ms: number) => void setSystemTime(new Date(EPOCH + ms));

/** One caller: record the start, then run the job exactly as the API does. */
async function verify() {
  const runId = `run-${++runNumber}`;
  await store.recordJobStart(TASK, runId, code, {
    operation: 'POST /run-verification',
    worktreePath: dir,
    revision: 'head',
  });
  const result = await runVerificationGateAndRecord(TASK, runId, dir, {} as never, code);
  return { runId, result, job: (await store.getJobByRunId(TASK, runId))! };
}

beforeEach(() => {
  events = [];
  code = 'code-1';
  environment = 'env-1';
  measurements = 0;
  at(0);
});
afterAll(() => void setSystemTime());

describe('a failure caused only by time limits', () => {
  test('timeout failure is measured once across three calls', async () => {
    const first = await verify();
    expect(first.result?.ok).toBe(false);
    expect(first.job.commands?.filter((c) => c.timedOut)).toHaveLength(1);
    at(5 * MIN);
    const second = await verify();
    at(20 * MIN);
    const third = await verify();

    expect(measurements).toBe(1);
    for (const reused of [second, third]) {
      expect(reused.result?.ok).toBe(false);
      expect(reused.job).toMatchObject({
        status: 'completed',
        ok: false,
        unverifiable: false,
        machineChecksOk: false,
        failedCheckNames: ['test'],
        reusedFromRunId: first.runId,
      });
    }
  });

  test('changed code measures again', async () => {
    await verify();
    code = 'code-2';
    await verify();
    expect(measurements).toBe(2);
    environment = 'env-2';
    await verify();
    expect(measurements).toBe(3);
  });

  test('reuse window boundary', async () => {
    await verify();
    at(60 * MIN - 1);
    await verify();
    expect(measurements).toBe(1);
    at(60 * MIN);
    await verify();
    expect(measurements).toBe(2);
  });

  test('reused record does not extend the window', async () => {
    await verify();
    at(59 * MIN);
    await verify();
    at(61 * MIN);
    await verify();
    expect(measurements).toBe(2);
  });

  test('newer real failure wins', async () => {
    await verify();
    at(MIN);
    await store.recordJobStart(TASK, 'real', code, {
      operation: 'gate',
      worktreePath: dir,
      revision: 'head',
    });
    await store.recordJobFinish(TASK, 'real', {
      status: 'completed',
      ok: false,
      unverifiable: false,
      checks: [{ name: 'test', ran: true, ok: false, errorCount: 1, details: 'assert' }],
      commands: [],
      fingerprintAtFinish: code,
      environmentId: environment,
    });
    at(2 * MIN);
    await verify();
    expect(measurements).toBe(2);
  });

  test('a run recorded without command marks is measured again', async () => {
    await verify();
    for (const event of events) {
      if (event.eventType === 'verification_job_finished') delete event.payload.commands;
    }
    await verify();
    expect(measurements).toBe(2);
  });

  test('an unreadable history measures', async () => {
    await verify();
    const read = events;
    events = null as never;
    await store.findReusableTimeoutFailure(TASK, code).then((found) => expect(found).toBeNull());
    events = read;
  });
});
