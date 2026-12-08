/**
 * stage-query.test
 *
 * Reading the stage records back: the list served to the UI, the stop it names,
 * and the `interrupted` finish written after a restart.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, debug: () => {}, warn: () => {}, error: () => {} }),
}));

type Row = {
  id: number;
  eventType: string;
  correlationId: string;
  payload: string;
  createdAt: Date;
};
let table: Row[] = [];
let nextAt = 10_000;
let sessionCreatedAt = new Date(0);
let readFails = false;
const writesWhenReady: boolean[] = [];

const { isWarmupComplete, resetReadinessForTests } = await import('../../system/startup-readiness');

function insert(eventType: string, payload: Record<string, unknown>) {
  table.push({
    id: table.length + 1,
    eventType,
    correlationId: `task-${payload.taskId}`,
    payload: JSON.stringify(payload),
    createdAt: new Date((nextAt += 1)),
  });
}

mock.module('../../../config', () => ({
  prisma: {
    timelineEvent: {
      findMany: async ({
        where,
      }: {
        where: { correlationId?: string; createdAt?: { gte: Date } };
      }) => {
        if (readFails) throw new Error('db is down');
        return table.filter(
          (r) =>
            (!where.correlationId || r.correlationId === where.correlationId) &&
            // The sweep window is relative to the real clock; the fake rows are not.
            (!where.createdAt || !where.correlationId || r.createdAt >= where.createdAt.gte),
        );
      },
    },
    developerModeConfig: { findUnique: async () => ({ id: 3 }) },
    agentSession: { findFirst: async () => ({ createdAt: sessionCreatedAt }) },
  },
}));
mock.module('../../memory/timeline', () => ({
  appendEvent: async (e: { eventType: string; payload: Record<string, unknown> }) => {
    writesWhenReady.push(isWarmupComplete());
    insert(e.eventType, e.payload);
    return { id: table.length };
  },
}));

const { readRunStages, readVerifyStop, sweepInterruptedStages } = await import('./stage-query');
const listVerifyStages = async (taskId: number, executionId = 7) =>
  (await readRunStages(taskId, executionId)).rows;
const { STAGE_INSTANCE_ID, flushVerifyStageWrites, resetVerifyStageState, traceVerifyStage } =
  await import('./stage-recorder');
const { completeWarmupThenSweep } = await import('../../system/startup-after-ready');

const start = (stageRunId: string, stage: string, instanceId = 'previous-boot', taskId = 4) =>
  insert('verify_stage_started', {
    taskId,
    stage,
    stageRunId,
    instanceId,
    startedAt: new Date(nextAt).toISOString(),
    executionId: 7,
  });
const finish = (stageRunId: string, stage: string, result: string, reason: string | null = null) =>
  insert('verify_stage_finished', {
    taskId: 4,
    stage,
    stageRunId,
    result,
    durationMs: 5,
    reason,
  });
const finishes = () =>
  table
    .filter((r) => r.eventType === 'verify_stage_finished')
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);

beforeEach(() => {
  table = [];
  nextAt = 10_000;
  sessionCreatedAt = new Date(0);
  readFails = false;
  writesWhenReady.length = 0;
  resetVerifyStageState();
});

const settle = (outcome: string, executionId = 7) =>
  insert('verify_stages_settled', { taskId: 4, executionId, outcome, reason: null });
const settles = () =>
  table
    .filter((r) => r.eventType === 'verify_stages_settled')
    .map((r) => JSON.parse(r.payload) as Record<string, unknown>);

describe('readRunStages', () => {
  test('pairs start and finish; an unfinished stage has no result', async () => {
    start('a', 'verification_gate');
    finish('a', 'verification_gate', 'passed');
    start('b', 'base_sync');

    expect(await listVerifyStages(4)).toMatchObject([
      { stage: 'verification_gate', result: 'passed', durationMs: 5 },
      { stage: 'base_sync', result: null, durationMs: null },
    ]);
  });

  test('stages of another run are left out of the rows, not out of the records', async () => {
    start('old', 'push');
    finish('old', 'push', 'passed');

    const read = await readRunStages(4, 8);
    expect(read.rows).toEqual([]);
    expect(read.records.stages).toHaveLength(1);
    expect((await readRunStages(4, null)).rows).toEqual([]);
  });
});

describe('readVerifyStop', () => {
  test('names the last finished stage that did not go through', async () => {
    start('a', 'base_sync');
    finish('a', 'base_sync', 'failed', '競合を解消できません');
    expect(await readVerifyStop(4)).toEqual({
      stage: 'base_sync',
      result: 'failed',
      reason: '競合を解消できません',
    });
  });

  test('is null when a later stage went through, or with no stages', async () => {
    expect(await readVerifyStop(4)).toBeNull();
    start('a', 'harness_sync');
    finish('a', 'harness_sync', 'failed');
    start('b', 'verification_gate');
    finish('b', 'verification_gate', 'passed');
    expect(await readVerifyStop(4)).toBeNull();
  });

  test('is null while a stage runs and when the read fails', async () => {
    start('a', 'push');
    finish('a', 'push', 'failed');
    let release!: () => void;
    const running = traceVerifyStage(
      4,
      'pr_creation',
      () => new Promise<void>((r) => (release = r)),
    );
    expect(await readVerifyStop(4)).toBeNull();
    release();
    await running;
    await flushVerifyStageWrites();
    readFails = true;
    expect(await readVerifyStop(4)).toBeNull();
  });
});

describe('sweepInterruptedStages', () => {
  test('row6 restart writes interrupted and nothing stays running', async () => {
    start('cut', 'verification_gate');

    expect(await sweepInterruptedStages()).toBe(1);

    expect(finishes()).toMatchObject([
      { stageRunId: 'cut', result: 'interrupted', durationMs: null },
    ]);
    expect((await listVerifyStages(4)).every((s) => s.result !== null)).toBe(true);
    expect(await readVerifyStop(4)).toMatchObject({
      stage: 'verification_gate',
      result: 'interrupted',
    });
  });

  test('sweep is idempotent', async () => {
    start('cut', 'base_sync');
    await sweepInterruptedStages();
    expect(await sweepInterruptedStages()).toBe(0);
    expect(finishes()).toHaveLength(1);
  });

  test('sweep skips current instance', async () => {
    start('mine', 'push', STAGE_INSTANCE_ID);
    expect(await sweepInterruptedStages()).toBe(0);
  });
});

describe('a restart between two stages', () => {
  const between = () => {
    start('a', 'verification_gate');
    finish('a', 'verification_gate', 'passed');
  };

  test('restart before settle is recorded as interrupted', async () => {
    resetReadinessForTests();
    between();

    await completeWarmupThenSweep();

    expect(settles()).toMatchObject([{ executionId: 7, outcome: 'interrupted' }]);
    expect(writesWhenReady).toEqual([true]);
    expect(await readVerifyStop(4)).toMatchObject({
      stage: 'verification_gate',
      result: 'interrupted',
    });
    expect(await sweepInterruptedStages()).toBe(0);
  });

  test('sweep leaves this boot untouched', async () => {
    start('mine', 'push', STAGE_INSTANCE_ID);
    finish('mine', 'push', 'passed');
    expect(await sweepInterruptedStages()).toBe(0);
  });

  test('a settled run and a run that already names its stop are left alone', async () => {
    between();
    settle('passed');
    expect(await sweepInterruptedStages()).toBe(0);
    start('b', 'diff_review');
    finish('b', 'diff_review', 'stopped');
    expect(await sweepInterruptedStages()).toBe(0);
  });

  test('records from before runs were attributed are not rewritten', async () => {
    insert('verify_stage_started', {
      taskId: 4,
      stage: 'push',
      stageRunId: 'legacy',
      instanceId: 'previous-boot',
      startedAt: new Date(nextAt).toISOString(),
    });
    finish('legacy', 'push', 'passed');
    expect(await sweepInterruptedStages()).toBe(0);
  });
});

describe('startup', () => {
  test('warmup completes before the sweep writes', async () => {
    resetReadinessForTests();
    start('cut', 'push');

    await completeWarmupThenSweep();

    expect(writesWhenReady).toEqual([true]);
    const warmup = readFileSync(
      join(import.meta.dir, '..', '..', 'system', 'startup-warmup.ts'),
      'utf8',
    );
    expect(warmup).toContain('void completeWarmupThenSweep();');
  });

  test('a failed sweep never rejects', async () => {
    readFails = true;
    await completeWarmupThenSweep();
    expect(isWarmupComplete()).toBe(true);
  });
});
