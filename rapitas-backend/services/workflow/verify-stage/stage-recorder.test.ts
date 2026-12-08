/**
 * stage-recorder.test
 *
 * Every stage that starts leaves one start and one finish record, with the
 * duration read from an injected clock; recording never alters the work it
 * observes. Display values and the in-memory "current stage" are pinned here.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = { eventType: string; correlationId?: string; payload: Record<string, unknown> };
const rows: Row[] = [];
let appendFails = false;
let appendGate: Promise<void> | null = null;
mock.module('../../memory/timeline', () => ({
  appendEvent: async (e: Row) => {
    await appendGate;
    if (appendFails) throw new Error('db is down');
    rows.push(e);
    return { id: rows.length };
  },
}));

const recorder = await import('./stage-recorder');
const { STAGE_DISPLAY, VERIFY_STAGES } = await import('./stage-types');
// Records are queued behind the stage; every assertion on rows waits for them.
const traceVerifyStage: typeof recorder.traceVerifyStage = (...args) =>
  recorder.traceVerifyStage(...args).finally(() => recorder.flushVerifyStageWrites());
const {
  currentVerifyStage,
  flushVerifyStageWrites,
  hasVerifyStageWork,
  holdVerifyEpilogue,
  recordStoppedStage,
  resetVerifyStageState,
  setVerifyStageClock,
  traceCurrentVerifyStage,
  withVerifyStageTask,
} = recorder;

let now = 0;
const finished = () => rows.filter((r) => r.eventType === 'verify_stage_finished');
const started = () => rows.filter((r) => r.eventType === 'verify_stage_started');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  rows.length = 0;
  appendFails = false;
  appendGate = null;
  now = 1_000;
  resetVerifyStageState();
  setVerifyStageClock(() => now);
});

describe('traceVerifyStage', () => {
  test('start, finish and settle carry the owning execution', async () => {
    const { withStageOwner } = await import('./stage-owner');
    await withStageOwner(
      7,
      () => 55,
      async () => {
        await traceVerifyStage(7, 'push', async () => null);
        recorder.recordStagesSettled(7, 'passed');
      },
    );
    await traceVerifyStage(7, 'push', async () => null);
    await flushVerifyStageWrites();

    expect(rows.map((r) => r.payload.executionId)).toEqual([55, 55, 55, null, null]);
    expect(rows[2].eventType).toBe('verify_stages_settled');
  });

  test('writes a start and a finish with name, duration and result', async () => {
    const value = await traceVerifyStage(7, 'pre_save_check', async () => {
      now += 4_200;
      return 'ok';
    });

    expect(value).toBe('ok');
    expect(rows.map((r) => r.eventType)).toEqual(['verify_stage_started', 'verify_stage_finished']);
    expect(started()[0].correlationId).toBe('task-7');
    expect(started()[0].payload).toMatchObject({
      taskId: 7,
      stage: 'pre_save_check',
      startedAt: new Date(1_000).toISOString(),
    });
    expect(typeof started()[0].payload.instanceId).toBe('string');
    expect(finished()[0].payload).toMatchObject({
      taskId: 7,
      stage: 'pre_save_check',
      result: 'passed',
      durationMs: 4_200,
      reason: null,
      stageRunId: started()[0].payload.stageRunId,
    });
  });

  test('a gate stage records whether the measurement was reused or run again', async () => {
    await traceVerifyStage(
      7,
      'verification_gate',
      async () => 'a',
      () => ({
        result: 'passed',
        reusedFromRunId: 'run-9',
      }),
    );
    await traceVerifyStage(7, 'reverification_gate', async () => 'b');
    await traceVerifyStage(7, 'local_commit', async () => 'c');

    expect(finished()[0].payload).toMatchObject({ gate: 'reused', reusedFromRunId: 'run-9' });
    expect(finished()[1].payload).toMatchObject({ gate: 'ran' });
    expect(finished()[2].payload).not.toHaveProperty('gate');
  });

  test('an exception is recorded as failed and rethrown', async () => {
    const run = traceVerifyStage(7, 'push', async () => {
      throw new Error('remote hung up');
    });

    await expect(run).rejects.toThrow('remote hung up');
    expect(finished()[0].payload).toMatchObject({ result: 'failed', reason: 'remote hung up' });
    expect(currentVerifyStage(7)).toBeNull();
  });

  test('zero duration is recorded', async () => {
    await traceVerifyStage(7, 'local_commit', async () => null);
    expect(finished()[0].payload.durationMs).toBe(0);
  });

  test('append failure does not alter the pipeline', async () => {
    appendFails = true;
    expect(await traceVerifyStage(7, 'base_sync', async () => 42)).toBe(42);
    await expect(
      traceVerifyStage(7, 'base_sync', async () => {
        throw new Error('own failure');
      }),
    ).rejects.toThrow('own failure');
    expect(hasVerifyStageWork(7)).toBe(false);
  });

  test('the current stage is registered before the first await', () => {
    const gate = deferred();
    const run = traceVerifyStage(7, 'diff_review', () => gate.promise);
    expect(currentVerifyStage(7)).toBe('diff_review');
    gate.resolve();
    return run;
  });

  test('overlapping runs show latest and fall back', async () => {
    const first = deferred();
    const second = deferred();
    const a = traceVerifyStage(7, 'verification_gate', () => first.promise);
    const b = traceVerifyStage(7, 'diff_review', () => second.promise);
    expect(currentVerifyStage(7)).toBe('diff_review');
    second.resolve();
    await b;
    expect(currentVerifyStage(7)).toBe('verification_gate');
    first.resolve();
    await a;
    expect(currentVerifyStage(7)).toBeNull();
  });

  test('same timestamp orders by sequence', async () => {
    const gate = deferred();
    const a = traceVerifyStage(7, 'pr_creation', () => gate.promise);
    const b = traceVerifyStage(7, 'push', () => gate.promise);
    expect(currentVerifyStage(7)).toBe('push');
    gate.resolve();
    await Promise.all([a, b]);
    expect(started().map((r) => r.payload.stage)).toEqual(['pr_creation', 'push']);
  });
});

describe('reason', () => {
  const reasonOf = async (reason: string) => {
    rows.length = 0;
    await traceVerifyStage(
      7,
      'push',
      async () => null,
      () => ({ result: 'failed', reason }),
    );
    return finished()[0].payload.reason as string;
  };

  test('reason is capped at 500', async () => {
    expect(await reasonOf('a'.repeat(500))).toBe('a'.repeat(500));
    expect(await reasonOf('a'.repeat(501))).toBe('a'.repeat(500));
  });

  test('reason is sanitized', async () => {
    expect(await reasonOf('失敗しました\r\nfatal: x\ndone')).toBe('失敗しました fatal: x done');
    // Low-entropy placeholders so the secret scan does not read them as real.
    expect(await reasonOf("unable to access 'https://user:aaaa@example.com/r.git'")).toBe(
      "unable to access 'https://***@example.com/r.git'",
    );
  });
});

describe('push context and holds', () => {
  test('traceCurrentVerifyStage records only inside a task context', async () => {
    await traceCurrentVerifyStage('push', async () => 'outside');
    expect(rows).toHaveLength(0);

    await withVerifyStageTask(9, async () => {
      await new Promise((r) => setTimeout(r, 0));
      await traceCurrentVerifyStage('push', async () => 'inside');
    });
    await flushVerifyStageWrites();
    expect(finished()[0].payload).toMatchObject({ taskId: 9, stage: 'push' });
  });

  test('recordStoppedStage leaves a start and a stopped finish', async () => {
    await recordStoppedStage(7, 'base_sync', 'stopped by user');
    await flushVerifyStageWrites();
    expect(started()).toHaveLength(1);
    expect(finished()[0].payload).toMatchObject({ result: 'stopped', reason: 'stopped by user' });
  });

  test('a stalled write never delays the stage, and the task stays busy', async () => {
    const stalled = deferred();
    appendGate = stalled.promise;
    expect(await recorder.traceVerifyStage(7, 'push', async () => 'done')).toBe('done');
    expect(currentVerifyStage(7)).toBeNull();
    expect(hasVerifyStageWork(7)).toBe(true);
    stalled.resolve();
    await flushVerifyStageWrites();
    expect(hasVerifyStageWork(7)).toBe(false);
    expect(rows).toHaveLength(2);
  });

  test('second hold survives first release', () => {
    const first = holdVerifyEpilogue(7);
    const second = holdVerifyEpilogue(7);
    first();
    first();
    expect(hasVerifyStageWork(7)).toBe(true);
    second();
    expect(hasVerifyStageWork(7)).toBe(false);
  });

  test('every stage maps to a display value', () => {
    expect(VERIFY_STAGES.map((s) => STAGE_DISPLAY[s])).toEqual([
      'pending',
      'checking',
      'checking',
      'checking',
      'checking',
      'syncing',
      'syncing',
      'syncing',
      'publishing',
      'publishing',
    ]);
  });
});
