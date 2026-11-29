/**
 * self-review-wiring.test (task 1583)
 *
 * The advisory self-review rides along the self-verification job: its result
 * is attached to the finish event, a failing self-review never fails the job,
 * and `ok` stays decided by the machine checks alone. Mocks mirror
 * verification-job-runner.test.ts (bun mock.module is process-global; run alone).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const runGitCommandMock = mock(async (args: string[]) => {
  if (args[0] === 'rev-parse') return 'head-1';
  if (args[0] === 'diff') return '';
  if (args[0] === 'ls-files') return '';
  return '';
});
mock.module('../../github/git-exec', () => ({ runGitCommand: runGitCommandMock }));

const findUniqueMock = mock(async () => ({
  title: 'Feature',
  description: '',
  acceptanceCriteria: null,
}));
mock.module('../../../config', () => ({
  prisma: { task: { findUnique: findUniqueMock } },
}));

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: mock(() => {}), warn: mock(() => {}), debug: mock(() => {}) }),
}));

const runAutomatedVerificationMock = mock(
  async (): Promise<{ ok: boolean; summary: string; checks: unknown[] }> => ({
    ok: true,
    summary: 'ok',
    checks: [],
  }),
);
const renderVerificationMarkdownMock = mock(() => '# 自動検証\nok');
mock.module('../../agents/verification/automated-verifier', () => ({
  runAutomatedVerification: runAutomatedVerificationMock,
  renderVerificationMarkdown: renderVerificationMarkdownMock,
  looksLikeBugFixTask: () => false,
  requiresTestsForTask: () => false,
}));

const readWorkflowFileMock = mock(async (): Promise<string | null> => null);
mock.module('../workflow-file-utils', () => ({ readWorkflowFile: readWorkflowFileMock }));

const resolvePreferredBaseBranchMock = mock(async (): Promise<string | null> => 'develop');
mock.module('../../task/task-resolver', () => ({
  resolvePreferredBaseBranch: resolvePreferredBaseBranchMock,
}));

const recordJobStartMock = mock(async () => {});
const recordJobFinishMock = mock(async () => {});
mock.module('../verification-job-store', () => ({
  recordJobStart: recordJobStartMock,
  recordJobFinish: recordJobFinishMock,
}));

const markStartedMock = mock((_ref: unknown) => {});
const markFinishedMock = mock((_ref: unknown) => {});
mock.module('../self-verification-activity', () => ({
  getActivityStore: () => ({ markStarted: markStartedMock, markFinished: markFinishedMock }),
}));

// Task 1583: the advisory self-review runs beside the gate. Mirrors every value export.
let selfReviewImpl: () => Promise<unknown> = async () => ({
  status: 'ok',
  model: 'm',
  findings: [{ key: 'boundary|AC1|a.ts', severity: 'major' }],
  scenarioRows: [{ id: 'AC1-main' }],
});
const runSelfReviewForJobMock = mock(() => selfReviewImpl());
mock.module('./self-review-runner', () => ({
  SELF_REVIEW_MODEL: 'm',
  SELF_REVIEW_TIMEOUT_MS: 1,
  findingKey: () => 'k',
  buildSelfReviewPrompt: () => '',
  parseSelfReviewReply: () => [],
  runSelfReview: async () => ({}),
  runSelfReviewForJob: runSelfReviewForJobMock,
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('../verification-job-runner');

beforeEach(() => {
  recordJobFinishMock.mockClear();
  runAutomatedVerificationMock.mockClear();
});

describe('self-review beside the gate (task 1583)', () => {
  it('attaches the self-review to the finish event without touching ok', async () => {
    runSelfReviewForJobMock.mockClear();
    const { cacheInputsBefore, keyBefore } = await beginVerificationRun(5, 'C:/wt/task-5');
    await runVerificationGateAndRecord(5, 'run-sr', 'C:/wt/task-5', cacheInputsBefore, keyBefore);
    expect(runSelfReviewForJobMock).toHaveBeenCalledTimes(1);
    const [, , outcome] = recordJobFinishMock.mock.calls[0] as [
      number,
      string,
      Record<string, unknown>,
    ];
    expect(outcome).toMatchObject({ status: 'completed', ok: true, selfReview: { status: 'ok' } });
  });

  it('a self-review that rejects does not fail the job', async () => {
    selfReviewImpl = async () => {
      throw new Error('model down');
    };
    try {
      const { cacheInputsBefore, keyBefore } = await beginVerificationRun(6, 'C:/wt/task-6');
      await runVerificationGateAndRecord(
        6,
        'run-sr2',
        'C:/wt/task-6',
        cacheInputsBefore,
        keyBefore,
      );
      const [, , outcome] = recordJobFinishMock.mock.calls[0] as [
        number,
        string,
        Record<string, unknown>,
      ];
      expect(outcome).toMatchObject({ status: 'completed', ok: true });
      expect(outcome.selfReview).toBeUndefined();
    } finally {
      selfReviewImpl = async () => ({ status: 'ok', model: 'm', findings: [], scenarioRows: [] });
    }
  });

  it('a failing gate stays ok:false even when the self-review has no findings', async () => {
    runAutomatedVerificationMock.mockImplementationOnce(async () => ({
      ok: false,
      summary: 'x',
      checks: [],
    }));
    const { cacheInputsBefore, keyBefore } = await beginVerificationRun(7, 'C:/wt/task-7');
    await runVerificationGateAndRecord(7, 'run-sr3', 'C:/wt/task-7', cacheInputsBefore, keyBefore);
    const [, , outcome] = recordJobFinishMock.mock.calls[0] as [
      number,
      string,
      Record<string, unknown>,
    ];
    expect(outcome).toMatchObject({ ok: false });
  });
});
