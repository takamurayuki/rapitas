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
mock.module('./self-review-once', () => ({
  PANEL_EVENTS: {},
  panelCorrelationId: () => 'c',
  runSelfReviewForJob: runSelfReviewForJobMock,
}));

const { beginVerificationRun, runVerificationGateAndRecord } =
  await import('../verification-job-runner');

beforeEach(() => {
  recordJobFinishMock.mockClear();
  runAutomatedVerificationMock.mockClear();
  runGitCommandMock.mockImplementation(async (args: string[]) =>
    args[0] === 'rev-parse' ? 'head-1' : '',
  );
  runAutomatedVerificationMock.mockImplementation(async () => ({
    ok: true,
    summary: 'ok',
    checks: [],
  }));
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

// Task 1587 (acceptance 2 and 4): the panel's findings reach the job record only.
describe('panel findings never decide pass/fail (task 1587)', () => {
  const run = async (taskId: number) => {
    const { cacheInputsBefore, keyBefore } = await beginVerificationRun(taskId, 'C:/wt/t');
    await runVerificationGateAndRecord(taskId, 'run-p', 'C:/wt/t', cacheInputsBefore, keyBefore);
    return recordJobFinishMock.mock.calls[0]![2] as Record<string, unknown>;
  };

  it('a blocker finding leaves ok:true and is not passed to the gate', async () => {
    runSelfReviewForJobMock.mockClear();
    selfReviewImpl = async () => ({
      status: 'ok',
      model: 'm',
      findings: [{ key: 'PANEL-KEY', severity: 'blocker', summary: 'PANEL-SUMMARY' }],
      scenarioRows: [],
    });
    const outcome = await run(12);
    expect(outcome).toMatchObject({ ok: true, machineChecksOk: true });
    expect(JSON.stringify(runAutomatedVerificationMock.mock.calls)).not.toContain('PANEL-');
    // Task 1587: the once-per-task limit needs the task id.
    expect((runSelfReviewForJobMock.mock.calls[0] as unknown[])[0]).toBe(12);
  });

  it('no findings leaves a failing check failed', async () => {
    selfReviewImpl = async () => ({ status: 'ok', model: 'm', findings: [], scenarioRows: [] });
    runAutomatedVerificationMock.mockImplementationOnce(async () => ({
      ok: false,
      summary: 'x',
      checks: [],
    }));
    expect(await run(13)).toMatchObject({ ok: false, machineChecksOk: false });
  });
});

// Task 1583 F5: a timed-out self-review still lets the job finish on the machine checks.
describe('self-review timeout beside the gate (F5)', () => {
  it('records the gate verdict and the timeout status', async () => {
    selfReviewImpl = async () => ({
      status: 'timeout',
      model: 'm',
      findings: [],
      scenarioRows: [],
    });
    try {
      const { cacheInputsBefore, keyBefore } = await beginVerificationRun(11, 'C:/wt/task-11');
      await runVerificationGateAndRecord(
        11,
        'run-to',
        'C:/wt/task-11',
        cacheInputsBefore,
        keyBefore,
      );
      const [, , outcome] = recordJobFinishMock.mock.calls[0] as [
        number,
        string,
        Record<string, unknown>,
      ];
      expect(outcome).toMatchObject({
        status: 'completed',
        ok: true,
        selfReview: { status: 'timeout' },
      });
    } finally {
      selfReviewImpl = async () => ({ status: 'ok', model: 'm', findings: [], scenarioRows: [] });
    }
  });
});

// NOTE: Kept here, not in verification-job-runner.test.ts (300-line limit); same mocks.
// Task 1583 (F2, review 1): an unconfirmed run still records why and the gate's own verdict.
describe('unverifiable reason and machine-check verdict (task 1583)', () => {
  const finishedOutcome = () => recordJobFinishMock.mock.calls[0]![2] as Record<string, unknown>;
  it('a null fingerprint with a failing lint is readable back as fingerprint_unavailable + lint', async () => {
    const { deriveRecord, buildFinishPayload } = await import('../verification-job-record');
    runAutomatedVerificationMock.mockImplementationOnce(async () => ({
      ok: false,
      summary: 'ng',
      checks: [
        { name: 'lint', ran: true, ok: false, details: 'x' },
        { name: 'test', ran: true, ok: true, details: '' },
      ],
    }));
    const { cacheInputsBefore } = await beginVerificationRun(8, 'C:/wt/task-8');
    await runVerificationGateAndRecord(8, 'run-n', 'C:/wt/task-8', cacheInputsBefore, null);
    const start = {
      runId: 'run-n',
      taskId: 8,
      fingerprint: null,
      processInstanceId: 'p',
      executionCodeVersion: 'p',
      startedAt: new Date().toISOString(),
    };
    const payload = buildFinishPayload(
      8,
      'run-n',
      finishedOutcome() as never,
      new Date().toISOString(),
    );
    const rec = deriveRecord(8, 'run-n', start, payload, {
      processInstanceId: 'p',
      staleRunningMs: 1e9,
    });
    expect(rec).toMatchObject({
      ok: false,
      unverifiable: true,
      unverifiableReason: 'fingerprint_unavailable',
      machineChecksOk: false,
      failedCheckNames: ['lint'],
    });
  });

  it('fingerprints that differ give inputs_changed, with the verdict kept', async () => {
    let diffCall = 0;
    runGitCommandMock.mockImplementation(async (args: string[]) => {
      if (args[0] === 'diff') return ++diffCall === 1 ? 'before' : 'after';
      return args[0] === 'rev-parse' ? 'head-1' : '';
    });
    const { cacheInputsBefore, keyBefore } = await beginVerificationRun(9, 'C:/wt/task-9');
    await runVerificationGateAndRecord(9, 'run-c', 'C:/wt/task-9', cacheInputsBefore, keyBefore);
    expect(finishedOutcome()).toMatchObject({
      ok: false,
      unverifiable: true,
      unverifiableReason: 'inputs_changed',
      machineChecksOk: true,
      failedCheckNames: [],
    });
  });

  it('a confirmed run records the verdict without a reason', async () => {
    const { cacheInputsBefore, keyBefore } = await beginVerificationRun(10, 'C:/wt/task-10');
    await runVerificationGateAndRecord(10, 'run-ok', 'C:/wt/task-10', cacheInputsBefore, keyBefore);
    expect(finishedOutcome()).toMatchObject({
      ok: true,
      unverifiable: false,
      machineChecksOk: true,
      failedCheckNames: [],
    });
    expect(finishedOutcome().unverifiableReason).toBeUndefined();
  });
});
