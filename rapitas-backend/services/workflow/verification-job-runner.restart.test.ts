/**
 * verification-job-runner — reusing a pass across a backend restart
 *
 * A pass recorded by an earlier process is reused only while everything that
 * can change the verdict (environmentId) is unchanged (2026-12-07: 29 re-runs,
 * 270 minutes, only because the process restarted). Runs the real runner, store
 * and environment id; only the environment probes and the gate are replaced.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../github/git-exec', () => ({
  runGitCommand: async (args: string[]) => (args[0] === 'rev-parse' ? 'head-1' : ''),
}));
mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: async () => ({ title: 'T', description: '', acceptanceCriteria: null }) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {}, error: () => {} }),
}));

const check = { name: 'typecheck', ran: true, ok: true, details: 'clean' };
const PASS = {
  ok: true,
  verdict: 'pass',
  summary: 'pass',
  checks: [check],
  changedFiles: ['a.ts'],
};
let duringGate: () => void = () => {};
let gateResult: Record<string, unknown> = PASS;
const runAutomatedVerification = mock(async () => {
  duringGate();
  return gateResult;
});
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification,
  renderVerificationMarkdown: () => '# md',
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));
mock.module('./implementation-summary/verification-view/content-snapshot', () => ({
  captureContentSnapshot: async () => ({}),
  hashPaths: async () => ({}),
  isContentChanged: () => null,
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
const selfReview = { status: 'ok', findings: [], scenarioRows: [{ id: 'AC1-main' }] };
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => selfReview,
}));

interface StoredEvent {
  eventType: string;
  correlationId?: string;
  payload: Record<string, unknown>;
}
let events: StoredEvent[] = [];
mock.module('../memory/timeline', () => ({
  appendEvent: async (e: StoredEvent) => {
    events.push(e);
    return { id: events.length };
  },
  queryEvents: async (o: { correlationId?: string }) => ({
    events: events.filter((e) => e.correlationId === o.correlationId).reverse(),
  }),
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('./verification-job-runner');
const { environmentProbes, toolHost } = await import('./verification-environment');

const COMPONENTS = ['code', 'dependencies', 'tools', 'env', 'base', 'settings'] as const;
const realProbes = { ...environmentProbes };
const realHost = { ...toolHost };
let values: Record<string, string | null> = {};

/** Runs one job through the production entry and returns its finish payload. */
async function verify() {
  const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(7, 'C:/wt/7');
  await runVerificationGateAndRecord(7, runId, 'C:/wt/7', cacheInputsBefore, keyBefore);
  const finish = events.find(
    (e) => e.eventType === 'verification_job_finished' && e.payload.runId === runId,
  );
  return { runId, payload: finish!.payload };
}

/** Makes every record so far look like it was written before a restart. */
function restart() {
  for (const e of events) {
    if (e.eventType === 'verification_job_started') e.payload.processInstanceId = 'previous-boot';
  }
}

beforeEach(() => {
  events = [];
  gateResult = PASS;
  duringGate = () => {};
  runAutomatedVerification.mockClear();
  values = Object.fromEntries(COMPONENTS.map((c) => [c, `${c}-1`]));
  for (const name of COMPONENTS) environmentProbes[name] = async () => values[name] ?? null;
});
afterAll(() => {
  Object.assign(environmentProbes, realProbes);
  Object.assign(toolHost, realHost);
});

describe('recording what the environment was made of (task 1886)', () => {
  test('records the six component ids on the finish event', async () => {
    const { payload } = await verify();
    expect(Object.keys(payload.environmentParts as object).sort()).toEqual([
      'base',
      'code',
      'dependencies',
      'env',
      'settings',
      'tools',
    ]);
    expect(payload.environmentMismatch).toBeUndefined();
  });

  test('records the differing component when an earlier pass is in another environment', async () => {
    const first = await verify();
    restart();
    values.settings = 'settings-2';
    const second = await verify();
    expect(second.payload.reusedFromRunId).toBeUndefined();
    expect(second.payload.environmentMismatch).toEqual({
      runId: first.runId,
      differing: ['settings'],
    });
  });

  // Both refusal paths, each from the production entry: a pass and a time-limit failure.
  const timedOutCheck = { name: 'test', ran: true, ok: false, errorCount: 1, details: 'timeout' };
  const PATHS = [
    { path: 'pass', result: PASS, commands: undefined },
    {
      path: 'time-limit failure',
      result: { ...PASS, ok: false, verdict: 'fail', checks: [timedOutCheck] },
      commands: [{ check: 'test', command: 'bun test', timedOut: true }],
    },
  ];

  /** Records the first run of a path; the gate mock runs no command, so its mark is added. */
  async function earlierRun({ result, commands }: (typeof PATHS)[number]) {
    gateResult = result;
    const first = await verify();
    if (commands) first.payload.commands = commands;
    restart();
    return first;
  }

  test.each(PATHS)('$path: the same environment is reused with its ids', async (path) => {
    const first = await earlierRun(path);
    const second = await verify();
    expect(second.payload.reusedFromRunId).toBe(first.runId);
    expect(second.payload.environmentParts).toEqual(first.payload.environmentParts);
    expect(second.payload.environmentMismatch).toBeUndefined();
  });

  test.each(PATHS)('$path: a changed env is re-measured and named', async (path) => {
    const first = await earlierRun(path);
    values.env = 'env-2';
    const second = await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    expect(second.payload.reusedFromRunId).toBeUndefined();
    expect(second.payload.environmentMismatch).toEqual({
      runId: first.runId,
      differing: ['env'],
    });
  });

  test('a reused record keeps the component ids of the run it copied', async () => {
    const first = await verify();
    restart();
    const second = await verify();
    expect(second.payload.environmentParts).toEqual(first.payload.environmentParts);
    expect(second.payload.environmentMismatch).toBeUndefined();
  });
});

describe('reusing a pass after a restart', () => {
  test('reuses a pass from a previous process with the same environment', async () => {
    const first = await verify();
    restart();
    const second = await verify();

    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);
    expect(second.payload).toMatchObject({
      ok: true,
      reusedFromRunId: first.runId,
      environmentId: first.payload.environmentId,
    });
    expect(typeof first.payload.environmentId).toBe('string');
  });

  test.each([...COMPONENTS])('re-measures when any one component differs: %s', async (name) => {
    await verify();
    restart();
    values[name] = `${name}-2`;
    const second = await verify();

    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
    expect(second.payload.reusedFromRunId).toBeUndefined();
  });

  test.each([
    { name: 'failed', result: { ...PASS, ok: false, verdict: 'fail' } },
    {
      name: 'unverifiable',
      result: { ...PASS, checks: [{ ...check, unverifiable: true }] },
    },
  ])('does not reuse a failed or unverifiable record: $name', async ({ result }) => {
    gateResult = result;
    await verify();
    restart();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
  });

  test('does not reuse an indeterminate pass', async () => {
    gateResult = { ...PASS, verdict: 'unknown', checks: [{ ...check, indeterminate: true }] };
    await verify();
    restart();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
  });

  test('does not reuse when environmentId is missing', async () => {
    const first = await verify();
    delete first.payload.environmentId;
    restart();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);

    events = [];
    values.tools = null;
    expect((await verify()).payload.environmentId).toBeNull();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(4);
  });

  test('records no environment id when it changed during the run', async () => {
    duringGate = () => (values.dependencies = 'dependencies-2');
    expect((await verify()).payload.environmentId).toBeNull();
  });

  test('re-measures after a restart when a real tool version changed', async () => {
    environmentProbes.tools = realProbes.tools;
    let pnpm = '9.0.0';
    const answer = async (command: string) => ({
      code: 0,
      stdout: command.includes('pnpm') ? pnpm : '1.0.0',
      stderr: '',
    });
    toolHost.which = (name) => `/tools/${name}`;
    toolHost.run = answer;
    toolHost.runDirect = answer;
    toolHost.listProjectDirs = async () => [''];
    await verify();
    restart();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(1);

    pnpm = '10.0.0';
    restart();
    await verify();
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
  });

  test('computes the environment id at most twice per measurement', async () => {
    let computed = 0;
    environmentProbes.code = async () => {
      computed += 1;
      return values.code ?? null;
    };
    const computedBy = async () => {
      computed = 0;
      await verify();
      return computed;
    };
    expect(await computedBy()).toBe(2);
    values.tools = 'tools-2'; // the earlier pass is a candidate, but does not match
    expect(await computedBy()).toBe(2);
    expect(await computedBy()).toBe(1); // reused
    expect(runAutomatedVerification).toHaveBeenCalledTimes(2);
  });

  test('reused record keeps commands and selfReview', async () => {
    const first = await verify();
    const commands = [{ command: 'bun test', exitCode: 0 }];
    first.payload.commands = commands;
    restart();
    const second = await verify();

    expect(second.payload).toMatchObject({ reusedFromRunId: first.runId, commands, selfReview });
  });
});
