/**
 * verification-job-runner — joining a measurement that is already running
 *
 * Requests for the same task and fingerprint that arrive while the gate runs
 * wait for it instead of starting another one (2026-12-07: 25 duplicate runs,
 * 148 minutes). Confirmed verdicts are shared; unconfirmed ones are re-measured.
 * Order is fixed by hand-resolved promises, not by timing.
 */
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';

let diffText = '';
mock.module('../github/git-exec', () => ({
  runGitCommand: async (args: string[]) => {
    if (args[0] === 'rev-parse') return 'head-1';
    return args[0] === 'diff' ? diffText : '';
  },
}));
const prisma = {
  task: { findUnique: async () => ({ title: 'T', description: '', acceptanceCriteria: null }) },
  agentExecution: { findFirst: async () => null },
};
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }),
}));

interface Pending {
  resolve: (r: unknown) => void;
  reject: (e: Error) => void;
}
const pending: Pending[] = [];
const runAutomatedVerification = mock(
  () => new Promise<unknown>((resolve, reject) => pending.push({ resolve, reject })),
);
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification,
  renderVerificationMarkdown: (r: { summary: string }) => `RENDERED ${r.summary}`,
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));
mock.module('../agents/verification/verification-measurement-record', () => ({
  recordVerificationMeasurement: async () => {},
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));

type Outcome = Record<string, unknown>;
const finishes = new Map<string, Outcome>();
let onFinish: (outcome: Outcome) => void = () => {};
mock.module('./verification-job-store', () => ({
  recordJobStart: async () => {},
  recordJobFinish: async (_taskId: number, runId: string, outcome: Outcome) => {
    finishes.set(runId, outcome);
    onFinish(outcome);
  },
  findReusablePassingJob: async () => null,
}));
let snapshotGate: Promise<void> | null = null;
mock.module('./implementation-summary/verification-view/content-snapshot', () => ({
  captureContentSnapshot: async () => {
    if (snapshotGate) await snapshotGate;
    return {};
  },
  hashPaths: async () => ({}),
  isContentChanged: () => null,
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => ({ status: 'ok', findings: [], scenarioRows: [] }),
}));
mock.module('./verification-environment', () => ({
  computeEnvironmentId: async () => 'env-1',
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('./verification-job-runner');
const { acquireMeasurement, inflightLimits } = await import('./verification-job-inflight');
const { buildGroundTruthBlock } = await import('./verifier-ground-truth');

const PASS = { ok: true, verdict: 'pass', summary: 'pass', checks: [], changedFiles: ['a.ts'] };
const FAIL = { ok: false, verdict: 'fail', summary: 'fail', checks: [], changedFiles: ['a.ts'] };
const defaultWaitMs = inflightLimits.waitMs;

/**
 * Fails instead of hanging when a run never settles: bun's test timeout does
 * not fire while the only thing pending is an unresolved promise.
 */
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the run never settled')), 3_000);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Lets every already-scheduled continuation run. */
const flush = () => Bun.sleep(20);

/** Starts a job the way the POST handler does, without running the gate yet. */
async function begin(taskId: number, worktree = `C:/wt/${taskId}`) {
  const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(taskId, worktree);
  return {
    runId,
    run: () => runVerificationGateAndRecord(taskId, runId, worktree, cacheInputsBefore, keyBefore),
  };
}

beforeEach(() => {
  diffText = '';
  pending.length = 0;
  finishes.clear();
  onFinish = () => {};
  snapshotGate = null;
  runAutomatedVerification.mockClear();
});
afterEach(() => {
  inflightLimits.waitMs = defaultWaitMs;
  setSystemTime();
});

describe('joining a running measurement', () => {
  test('concurrent requests measure once and share the result', async () => {
    const a = await begin(101);
    const b = await begin(101);
    const runs = [a.run(), b.run()];
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    pending[0]!.resolve(PASS);
    const [first, second] = await within(Promise.all(runs));

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(finishes.get(b.runId)).toMatchObject({
      status: 'completed',
      ok: true,
      unverifiable: false,
      reusedFromRunId: a.runId,
      environmentId: 'env-1',
      selfReview: { status: 'ok' },
    });
    expect(finishes.get(b.runId)?.checkTiming).toBeUndefined();
  });

  test('shares a confirmed failure', async () => {
    const a = await begin(102);
    const b = await begin(102);
    const runs = [a.run(), b.run()];
    await flush();
    pending[0]!.resolve(FAIL);
    const [, second] = await within(Promise.all(runs));

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(second).toMatchObject({ ok: false, verdict: 'fail' });
    expect(finishes.get(b.runId)).toMatchObject({ ok: false, reusedFromRunId: a.runId });
  });

  test('joins a run that finishes during begin', async () => {
    const a = await begin(103);
    const first = a.run();
    await flush();
    let openSnapshot = () => {};
    snapshotGate = new Promise<void>((resolve) => (openSnapshot = resolve));
    const late = begin(103);
    await flush();
    pending[0]!.resolve(FAIL);
    await within(first);
    openSnapshot();
    const b = await within(late);
    await within(b.run());

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(finishes.get(b.runId)).toMatchObject({ reusedFromRunId: a.runId });
  });

  test.each([
    {
      leader: 'unverifiable',
      end: (p: Pending) => p.resolve({ ...FAIL, unverifiable: true }),
    },
    { leader: 'crashed', end: (p: Pending) => p.reject(new Error('boom')) },
  ])('one follower re-measures after an $leader leader', async ({ leader, end }) => {
    const taskId = leader === 'crashed' ? 104 : 105;
    const jobs = [await begin(taskId), await begin(taskId), await begin(taskId)];
    const runs = jobs.map((j) => j.run());
    await flush();
    end(pending[0]!);
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(PASS);
    const results = await within(Promise.all(runs));

    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    expect(results[1]).toMatchObject({ summary: 'pass' });
    expect(results[2]).toMatchObject({ summary: 'pass' });
  });

  test('does not share an unknown verdict', async () => {
    const a = await begin(106);
    const b = await begin(106);
    const runs = [a.run(), b.run()];
    await flush();
    pending[0]!.resolve({ ...PASS, verdict: 'unknown' });
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(PASS);
    await within(Promise.all(runs));
    expect(finishes.get(b.runId)?.reusedFromRunId).toBeUndefined();
  });

  test('releases after a crash', async () => {
    const a = await begin(107);
    const first = a.run();
    await flush();
    pending[0]!.reject(new Error('boom'));
    expect(await within(first)).toBeNull();

    const second = (await begin(107)).run();
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(PASS);
    await within(second);
  });

  test('different task or key measures separately', async () => {
    const jobs = [await begin(108), await begin(109, 'C:/wt/108'), await begin(108, 'C:/wt/other')];
    const runs = jobs.map((j) => j.run());
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(3);
    pending.forEach((p) => p.resolve(PASS));
    await within(Promise.all(runs));
  });

  test('a follower past the wait limit measures itself', async () => {
    inflightLimits.waitMs = 0;
    const a = await begin(110);
    const b = await begin(110);
    const runs = [a.run(), b.run()];
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending.forEach((p) => p.resolve(PASS));
    await within(Promise.all(runs));
  });

  test('late leader keeps successor', async () => {
    const stuck = (await begin(111)).run();
    await flush();
    inflightLimits.waitMs = 5;
    const successor = (await begin(111)).run();
    await Bun.sleep(40);
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending[0]!.resolve(PASS);
    await within(stuck);

    inflightLimits.waitMs = defaultWaitMs;
    const third = (await begin(111)).run();
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    pending[1]!.resolve(PASS);
    await within(Promise.all([successor, third]));
  });

  test('an expired waiter does not unregister a freshly started successor', async () => {
    const first = await acquireMeasurement(114, 'k');
    const patient = acquireMeasurement(114, 'k'); // woken first, so it leads next
    inflightLimits.waitMs = 60_000;
    const hurried = acquireMeasurement(114, 'k');
    setSystemTime(new Date(Date.now() + 120_000)); // past `hurried`'s deadline only
    first.lease!.release();
    const successor = await within(patient);
    const expired = await within(hurried);
    setSystemTime();

    let joined = false;
    const later = acquireMeasurement(114, 'k').then((a) => ((joined = true), a));
    // Ending the expired one's own run must leave `later` waiting for the successor.
    expired.lease!.release();
    await flush();
    expect(joined).toBe(false);

    successor.lease!.release();
    (await within(later)).lease!.release();
  });

  test('follower records unverifiable when inputs changed', async () => {
    const a = await begin(112);
    const b = await begin(112);
    // The edit lands after the leader fingerprinted its result, before the follower does.
    onFinish = () => (diffText = 'edited while waiting');
    const runs = [a.run(), b.run()];
    await flush();
    pending[0]!.resolve(PASS);
    await within(Promise.all(runs));

    expect(finishes.get(a.runId)).toMatchObject({ ok: true, unverifiable: false });
    expect(finishes.get(b.runId)).toMatchObject({
      ok: false,
      unverifiable: true,
      unverifiableReason: 'inputs_changed',
      reusedFromRunId: a.runId,
    });
    expect(finishes.get(b.runId)?.checks).toBeUndefined();
  });

  test('verifier ground truth and self-verification measure once', async () => {
    const own = (await begin(113)).run();
    await flush();
    const block = buildGroundTruthBlock({
      taskId: 113,
      task: { title: 'T', description: null },
      language: 'en',
      worktreePath: 'C:/wt/113',
      preferredBaseBranch: 'develop',
      diffFingerprint: 'fp',
    });
    await flush();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    pending[0]!.resolve(PASS);

    expect(await within(own)).toMatchObject({ summary: 'pass' });
    expect(await within(block)).toContain('RENDERED pass');
    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
  });
});
