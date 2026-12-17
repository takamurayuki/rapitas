/**
 * verification-job-runner — reuse a passing run on identical code
 *
 * When this backend already has a passing, confirmed run on the exact same
 * fingerprint, the job records that result instead of running lint/typecheck/
 * tests again (2026-12-07: the same gate ran up to three times per verify
 * round). Otherwise the gate runs as before.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

mock.module('../github/git-exec', () => ({
  runGitCommand: async (args: string[]) => (args[0] === 'rev-parse' ? 'head-1' : ''),
}));
mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: async () => ({ title: 'T', description: '', acceptanceCriteria: null }) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, debug: () => {} }),
}));
const runAutomatedVerificationMock = mock(async () => ({
  ok: true,
  verdict: 'pass',
  summary: 'fresh',
  checks: [],
  changedFiles: [],
}));
mock.module('../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: runAutomatedVerificationMock,
  renderVerificationMarkdown: () => '# fresh',
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => null }));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));

const recordJobFinishMock = mock(async (..._args: unknown[]) => {});
let reusable: unknown = null;
let jobsById: Record<string, unknown> = {};
mock.module('./verification-job-store', () => ({
  recordJobStart: async () => {},
  recordJobFinish: recordJobFinishMock,
  findReusablePassingJob: async () => reusable,
  getJobByRunId: async (_taskId: number, runId: string) => jobsById[runId] ?? null,
}));
mock.module('./implementation-summary/verification-view/content-snapshot', () => ({
  captureContentSnapshot: async () => ({}),
  hashPaths: async () => ({}),
  isContentChanged: () => null,
}));
mock.module('./self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: () => {}, markFinished: () => {} }),
}));
mock.module('./self-check/self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: async () => undefined,
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('./verification-job-runner');

const passingCheck = { name: 'typecheck', ran: true, ok: true, details: 'clean' };

beforeEach(() => {
  reusable = null;
  jobsById = {};
  recordJobFinishMock.mockClear();
  runAutomatedVerificationMock.mockClear();
});

describe('runVerificationGateAndRecord reuse', () => {
  it('records the earlier passing run without running the gate again', async () => {
    reusable = {
      runId: 'earlier',
      status: 'completed',
      ok: true,
      unverifiable: false,
      checks: [passingCheck],
      changedFiles: ['a.ts'],
      summary: 'earlier pass',
      markdown: '# earlier',
      machineChecksOk: true,
      failedCheckNames: [],
    };
    const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(1, 'C:/wt/1');
    const result = await runVerificationGateAndRecord(
      1,
      runId,
      'C:/wt/1',
      cacheInputsBefore,
      keyBefore,
    );

    expect(runAutomatedVerificationMock).not.toHaveBeenCalled();
    const [, recordedRunId, outcome] = recordJobFinishMock.mock.calls[0] as [
      number,
      string,
      Record<string, unknown>,
    ];
    expect(recordedRunId).toBe(runId);
    expect(outcome).toMatchObject({
      status: 'completed',
      ok: true,
      unverifiable: false,
      checks: [passingCheck],
      changedFiles: ['a.ts'],
      reusedFromRunId: 'earlier',
      fingerprintAtFinish: keyBefore,
    });
    expect(result).toMatchObject({
      ok: true,
      verdict: 'pass',
      checks: [passingCheck],
      changedFiles: ['a.ts'],
    });
  });

  // Task 1971 (2026-12-17): a pass reused nine times lost its criteria snapshot, so the
  // claim template came back null and the verifier could not write the required claim.
  it.each([
    ['its own snapshot', { acceptanceCriteria: ['kept'] }, {}],
    [
      'the snapshot of the run it reused',
      { reusedFromRunId: 'origin' },
      { origin: { runId: 'origin', status: 'completed', acceptanceCriteria: ['kept'] } },
    ],
  ])('a reused pass carries the criteria from %s', async (_name, extra, others) => {
    reusable = {
      runId: 'earlier',
      status: 'completed',
      ok: true,
      unverifiable: false,
      checks: [passingCheck],
      changedFiles: ['a.ts'],
      summary: 'earlier pass',
      markdown: '# earlier',
      ...extra,
    };
    jobsById = others;
    const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(1, 'C:/wt/1');
    await runVerificationGateAndRecord(1, runId, 'C:/wt/1', cacheInputsBefore, keyBefore);

    const outcome = recordJobFinishMock.mock.calls[0][2] as Record<string, unknown>;
    expect(outcome.reusedFromRunId).toBe('earlier');
    expect(outcome.acceptanceCriteria).toEqual(['kept']);
  });

  it('runs the gate when nothing reusable exists', async () => {
    const { runId, cacheInputsBefore, keyBefore } = await beginVerificationRun(1, 'C:/wt/1');
    const result = await runVerificationGateAndRecord(
      1,
      runId,
      'C:/wt/1',
      cacheInputsBefore,
      keyBefore,
    );
    expect(runAutomatedVerificationMock).toHaveBeenCalledTimes(1);
    const outcome = recordJobFinishMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(outcome.reusedFromRunId).toBeUndefined();
    expect(result?.summary).toBe('fresh');
  });
});
