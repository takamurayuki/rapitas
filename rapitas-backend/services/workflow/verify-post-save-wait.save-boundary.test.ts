/**
 * verify-post-save-wait.save-boundary.test
 *
 * Task 1803: the post-save limit starts at the successful write of verify.md, not at
 * the checks after it. The real race runs the real save paths (CLI final message, CLI
 * stdout extraction, HTTP save); only the write, the structure validation and the
 * completion gate are stand-ins released by hand.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
mock.module('../../config/database', () => ({
  prisma: {
    task: { findMany: async () => [], findUnique: async () => null },
    agentExecution: { findFirst: async () => null },
    workflowTransition: { findFirst: async () => null },
    workflowFile: { findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('./late-fail-verify/state', () => ({ hasUnresolvedLateFailVerify: async () => false }));
const timeline = await import('../memory/timeline');
mock.module('../memory/timeline', () => ({ ...timeline, appendEvent: async () => {} }));

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Per-test behaviour of the three stand-ins, plus what they observed. */
let write: { mode: 'ok' | 'fail' | 'held'; calls: string[]; stored: string | null };
let validation: Deferred;
let gate: Deferred;
let published: boolean[];

const fileUtils = await import('./workflow-file-utils');
mock.module('./workflow-file-utils', () => ({
  ...fileUtils,
  readWorkflowFile: async () => write.stored,
  writeWorkflowFile: async (_taskId: number, type: string, content: string) => {
    write.calls.push(type);
    if (write.mode === 'held') await new Promise(() => {});
    if (write.mode === 'fail') throw new Error('write failed');
    write.stored = content;
    return content;
  },
}));
const helpers = await import('./workflow-cli-executor-helpers');
mock.module('./workflow-cli-executor-helpers', () => ({
  ...helpers,
  validateOutputWithMeasured: async () => {
    await validation.promise;
    return { ok: true, missingSections: [], severity: 0, summary: 'ok' };
  },
}));
const planForVerify = await import('./plan-for-verify');
mock.module('./plan-for-verify', () => ({
  ...planForVerify,
  loadPlanContentForVerify: async () => '',
}));
const research = await import('./research-complexity');
mock.module('./research-complexity', () => ({
  ...research,
  applyResearchAssessedComplexity: async () => {},
}));
mock.module('./workflow-cli-executor-verify-gate', () => ({
  // Stands in for the completion gate: automated verification, then PR creation.
  resolveVerifyPhaseStatus: async () => {
    await gate.promise;
    await publish();
    return 'completed';
  },
}));
// Plan approval never runs for a verify phase; loading its graph would only add directory
// descriptors to the single CI test process, which the keyring tests need to stay below 1024.
mock.module('./plan-auto-approve', () => ({ maybeAutoApprovePlan: async () => null }));
// Preloaded so the dynamic imports on the save paths do not outlast a clock step.
await import('./phase-critic/critic-rejection-guard');

const wait = await import('./verify-post-save-wait');
const { notifyAgentStarting } = await import('./phase-clock-signal');
const { raceWorkflowAdvance } = await import('./workflow-runner-item-helpers');
const { harvestInvestigationOutput, loadPhaseArtifact } =
  await import('./workflow-cli-executor-epilogue-artifact');
const { runPhaseEpilogue } = await import('./workflow-cli-executor-epilogue');
const { prepareAndPersistContent } =
  await import('../../routes/workflow/handlers/file-save/content-prep');
const { publicationAborted } = await import('./publication-cancellation-guard');
const { trackPublication, resetPublicationActivity } =
  await import('./publish/publication-activity');
const { getAbandonedAt, registerExecution, resetExecutionLedger } =
  await import('../scheduling/auto-restart-merged-code/execution-ledger');

const TASK = 1803;
const MIN = 60_000;
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** What the publication does: it asks the guard at each boundary it passes. */
async function publish(): Promise<void> {
  for (const boundary of ['entry', 'after_verification_gate', 'before_pr'] as const) {
    published.push(await publicationAborted(TASK, boundary));
  }
}

/** Manual clock: timers fire in time order while the test advances it. */
function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout: (fn: () => void, ms: number) => {
      pending.set(++seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (id: unknown) => void pending.delete(id as number),
  };
  async function advanceTo(minutes: number) {
    const target = minutes * MIN;
    for (;;) {
      const next = [...pending].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next || next[1].at > target) break;
      pending.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await flush();
    }
    now = target;
    for (let i = 0; i < 5; i++) await flush();
  }
  return { timers, advanceTo };
}

type SavePath = 'final-message' | 'extraction' | 'http';
type FileType = 'verify' | 'research';
const PATHS: SavePath[] = ['final-message', 'extraction', 'http'];

const report = (fileType: FileType) =>
  [
    fileType === 'verify' ? '# 検証レポート' : '# 調査レポート',
    '',
    '## 概要',
    '保存の境界を確かめるための本文です。'.repeat(10),
  ].join('\n');

const transitionOf = (fileType: FileType) =>
  fileType === 'verify'
    ? ({ role: 'verifier', outputFile: 'verify', nextStatus: 'completed' } as const)
    : ({ role: 'researcher', outputFile: 'research', nextStatus: 'research_done' } as const);

const phaseParams = (fileType: FileType, result: { output: string; finalMessage?: string }) => ({
  taskId: TASK,
  transition: transitionOf(fileType),
  session: { id: 1 },
  result: { success: true, ...result },
  resolvedWorktreePath: null,
  language: 'ja' as const,
  phaseStartedAt: new Date(),
});

/** Run only the step of a path that writes the report. */
async function saveVia(path: SavePath, fileType: FileType): Promise<void> {
  if (path === 'final-message') {
    const params = phaseParams(fileType, { output: '', finalMessage: report(fileType) });
    await harvestInvestigationOutput({ ...params, isInvestigationPhase: true });
  } else if (path === 'extraction') {
    await loadPhaseArtifact(phaseParams(fileType, { output: report(fileType) }));
  } else {
    await prepareAndPersistContent({
      taskId: TASK,
      fileType,
      body: { content: report(fileType) },
      currentStatusForGuard: 'in_progress',
    }).catch(() => {});
  }
}

/** The whole verify run of a path: save, then the processing that follows it. */
async function verifyRun(path: SavePath): Promise<void> {
  if (path === 'http') {
    await saveVia(path, 'verify');
    await validation.promise;
    await gate.promise;
    await publish();
    return;
  }
  if (path === 'final-message') {
    await saveVia(path, 'verify');
    await runPhaseEpilogue(phaseParams('verify', { output: '' }));
    return;
  }
  // The extraction save happens inside the epilogue, when no artifact exists yet.
  await runPhaseEpilogue(phaseParams('verify', { output: report('verify') }));
}

type Outcome = 'pending' | 'result' | 'released' | 'timeout' | 'run_error';

/** Race a run that starts `body` at minute `startAt` on the fake clock. */
function startRace(body: () => Promise<void>, startAt = 29) {
  const clock = fakeClock();
  const seen: { outcome: Outcome } = { outcome: 'pending' };
  const advanceWorkflow = () =>
    trackPublication(TASK, async () => {
      // What the real dispatch does first: the phase limit counts from here (task 1860).
      notifyAgentStarting(TASK);
      await new Promise<void>((resolve) => void clock.timers.setTimeout(resolve, startAt * MIN));
      await body();
      return { success: true, role: 'verifier', status: 'completed' } as never;
    });
  registerExecution(TASK);
  void raceWorkflowAdvance({ advanceWorkflow }, TASK, 30 * MIN, {
    phase: 'in_progress',
    timers: clock.timers,
  }).then(
    (result) => (seen.outcome = wait.isPostSaveRelease(result) ? 'released' : 'result'),
    (err: Error) =>
      (seen.outcome = err.message.includes('Phase execution timeout') ? 'timeout' : 'run_error'),
  );
  return { clock, seen };
}

const never = () => new Promise<void>(() => {});

/** At minute 30 the phase limit fired and abandoned the run's publication. */
async function expectTimeoutAt30(race: ReturnType<typeof startRace>) {
  await race.clock.advanceTo(30);
  expect(race.seen.outcome).toBe('timeout');
  expect(getAbandonedAt(TASK)).not.toBeNull();
}

beforeEach(() => {
  wait.resetPostSaveWait();
  resetPublicationActivity();
  resetExecutionLedger();
  write = { mode: 'ok', calls: [], stored: null };
  validation = deferred();
  gate = deferred();
  published = [];
});

describe('rows 1-3: saved at 29, the following processing held past 30', () => {
  for (const path of PATHS) {
    test(`${path}: waits to 44, then the publication still goes through`, async () => {
      const race = startRace(() => verifyRun(path));
      await race.clock.advanceTo(29);
      expect(write.calls).toEqual(['verify']);
      await race.clock.advanceTo(30);
      expect(race.seen.outcome).toBe('pending');
      await race.clock.advanceTo(43);
      expect(race.seen.outcome).toBe('pending');
      await race.clock.advanceTo(44);
      expect(race.seen.outcome).toBe('released');
      expect(published).toEqual([]);

      validation.resolve();
      gate.resolve();
      await race.clock.advanceTo(45);
      expect(published).toEqual([false, false, false]);
      expect(getAbandonedAt(TASK)).toBeNull();
      expect(race.seen.outcome).toBe('released');
    });
  }
});

describe('rows 4-5: no successful write before the phase limit', () => {
  for (const path of PATHS) {
    test(`row 4 ${path}: the write itself outlasts the limit`, async () => {
      write.mode = 'held';
      const race = startRace(() => saveVia(path, 'verify'));
      await race.clock.advanceTo(29);
      expect(write.calls).toEqual(['verify']);
      await expectTimeoutAt30(race);
    });

    test(`row 5 ${path}: the write fails`, async () => {
      write.mode = 'fail';
      const race = startRace(async () => {
        await saveVia(path, 'verify');
        await never();
      });
      await race.clock.advanceTo(29);
      expect(write.calls).toEqual(['verify']);
      await expectTimeoutAt30(race);
    });
  }
});

describe('rows 6-7: nothing that counts as a save of this verify.md', () => {
  for (const path of PATHS) {
    test(`row 6 ${path}: a research save`, async () => {
      const race = startRace(async () => {
        await saveVia(path, 'research');
        await never();
      });
      await race.clock.advanceTo(29);
      expect(write.calls).toEqual(['research']);
      await expectTimeoutAt30(race);
    });
  }

  test('row 7: only the previous verify.md is read and the gate is held', async () => {
    write.stored = report('verify');
    validation.resolve();
    const race = startRace(() => verifyRun('extraction'));
    await race.clock.advanceTo(29);
    expect(write.calls).toEqual([]);
    await expectTimeoutAt30(race);
  });
});

describe('row 8: saved at 29, validation and gate end at 35', () => {
  for (const path of PATHS) {
    test(`${path}: the ordinary result, published without abandonment`, async () => {
      const race = startRace(() => verifyRun(path));
      await race.clock.advanceTo(29);
      expect(write.calls).toEqual(['verify']);
      await race.clock.advanceTo(35);
      expect(race.seen.outcome).toBe('pending');
      validation.resolve();
      gate.resolve();
      await race.clock.advanceTo(35);
      expect(race.seen.outcome).toBe('result');
      expect(published).toEqual([false, false, false]);
      expect(getAbandonedAt(TASK)).toBeNull();
    });
  }
});
