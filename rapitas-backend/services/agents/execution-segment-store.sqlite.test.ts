/**
 * execution-segment-store.sqlite.test
 *
 * Real SQLite: when a stretch is recorded, what it carries over, and how read /
 * write failures and heartbeat restarts behave (task 1774).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
  raw,
  setAfterOperation,
  disposeDatabase,
  db,
} from '../workflow/task-iteration-budget.sqlite.test-support';
import type { PrismaClientInstance } from './orchestrator/types';

const { createSegmentTracker, readExecutionSegments } = await import('./execution-segment-store');
const { startExecutionHeartbeat, stopExecutionHeartbeat } =
  await import('./orchestrator/execution-heartbeat');

const client = db as unknown as PrismaClientInstance;
const H = 3_600_000;
const T0 = Date.now() - 100 * H;

afterEach(() => setAfterOperation(null));
afterAll(disposeDatabase);

async function newRun(data: Record<string, unknown> = {}) {
  const task = await raw.task.create({ data: { title: 't' } });
  const cfg = await raw.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await raw.agentSession.create({ data: { configId: cfg.id } });
  const run = await raw.agentExecution.create({
    data: {
      sessionId: session.id,
      command: 'implement',
      status: 'running',
      startedAt: new Date(T0),
      heartbeatAt: new Date(T0 + 2 * H),
      ...data,
    },
  });
  return { taskId: task.id, id: run.id };
}

const segmentsOf = async (run: { taskId: number; id: number }) =>
  (await readExecutionSegments(client, run.taskId)).get(run.id) ?? [];

/** A tracker with a settable clock; `beat` also writes heartbeatAt like the real one. */
function harness(id: number, resumed: boolean, startMs: number) {
  const clock = { ms: startMs };
  const tracker = createSegmentTracker(client, id, { resumed }, () => clock.ms);
  const beat = async (atMs: number) => {
    clock.ms = atMs;
    const writable = await tracker.beforeBeat();
    if (writable) {
      await raw.agentExecution.update({ where: { id }, data: { heartbeatAt: new Date(atMs) } });
      tracker.beatSucceeded();
    }
    return writable;
  };
  return { beat };
}

describe('createSegmentTracker', () => {
  test('resumed は1件記録し、直前の heartbeat までを carriedMs にする', async () => {
    const run = await newRun();
    const { beat } = harness(run.id, true, T0 + 40 * H);
    await beat(T0 + 40 * H);
    await beat(T0 + 40 * H + 15_000);
    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 40 * H, carriedMs: 2 * H, baseMs: 0 },
    ]);
  });

  test('通常の実行は記録せず、空きは60,000msでは区切らず60,001msで区切る', async () => {
    const run = await newRun();
    const { beat } = harness(run.id, false, T0 + 2 * H);
    await beat(T0 + 2 * H);
    await beat(T0 + 2 * H + 60_000);
    expect(await segmentsOf(run)).toHaveLength(0);
    await beat(T0 + 2 * H + 120_001);
    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 2 * H + 120_001, carriedMs: 2 * H + 60_000, baseMs: 0 },
    ]);
  });

  test('2回目の再開は前の区間を引き継ぐ', async () => {
    const run = await newRun({ executionTimeMs: H });
    await harness(run.id, true, T0 + 40 * H).beat(T0 + 40 * H);
    await raw.agentExecution.update({
      where: { id: run.id },
      data: { heartbeatAt: new Date(T0 + 43 * H) },
    });
    await harness(run.id, true, T0 + 60 * H).beat(T0 + 60 * H);
    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 40 * H, carriedMs: H, baseMs: H },
      { segmentStartMs: T0 + 60 * H, carriedMs: 4 * H, baseMs: H },
    ]);
  });

  test('停止操作で cancelled になった行も区間1件で、今回分は増えない', async () => {
    const run = await newRun({ status: 'cancelled' });
    await harness(run.id, true, T0 + 40 * H).beat(T0 + 40 * H);
    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 40 * H, carriedMs: 2 * H, baseMs: 0 },
    ]);
  });

  test('書き込み失敗は最初の控えを保持して次の beat で再試行する', async () => {
    const run = await newRun();
    let fail = true;
    setAfterOperation(async () => {});
    const failing = {
      ...client,
      agentExecution: client.agentExecution,
      activityLog: {
        findMany: client.activityLog.findMany,
        create: async (args: Parameters<typeof raw.activityLog.create>[0]) => {
          if (fail) throw new Error('db down');
          return raw.activityLog.create(args);
        },
      },
    } as unknown as PrismaClientInstance;
    const clock = { ms: T0 + 40 * H };
    const tracker = createSegmentTracker(failing, run.id, { resumed: true }, () => clock.ms);

    expect(await tracker.beforeBeat()).toBe(true);
    await raw.agentExecution.update({
      where: { id: run.id },
      data: { heartbeatAt: new Date(clock.ms) },
    });
    tracker.beatSucceeded();
    fail = false;
    clock.ms += 15_000;
    await tracker.beforeBeat();

    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 40 * H, carriedMs: 2 * H, baseMs: 0 },
    ]);
  });

  test('読み取り失敗の回は heartbeat を書かせず、次の回に最初の時刻で記録する', async () => {
    const run = await newRun();
    const { beat } = harness(run.id, true, T0 + 40 * H);
    setAfterOperation(async ({ model }) => {
      if (model === 'AgentExecution') throw new Error('db down');
    });
    expect(await beat(T0 + 40 * H)).toBe(false);
    setAfterOperation(null);
    expect(await beat(T0 + 40 * H + 15_000)).toBe(true);
    expect(await segmentsOf(run)).toEqual([
      { segmentStartMs: T0 + 40 * H, carriedMs: 2 * H, baseMs: 0 },
    ]);
  });

  test('壊れた metadata は読み飛ばす', async () => {
    const run = await newRun();
    for (const metadata of ['{broken', 'null', '{"executionId":1}', null]) {
      await raw.activityLog.create({
        data: { taskId: run.taskId, action: 'agent_execution.segment_started', metadata },
      });
    }
    expect((await readExecutionSegments(client, run.taskId)).size).toBe(0);
  });
});

describe('startExecutionHeartbeat', () => {
  test('resumed は残ったタイマーを作り直し、重ねて呼んでも beat は重ならない', async () => {
    const run = await newRun();
    const first = startExecutionHeartbeat(client, run.id);
    await first;
    expect(await segmentsOf(run)).toHaveLength(0);
    // Without `resumed` a second start is a no-op.
    await startExecutionHeartbeat(client, run.id);
    expect(await segmentsOf(run)).toHaveLength(0);

    await startExecutionHeartbeat(client, run.id, { resumed: true });
    stopExecutionHeartbeat(run.id);
    expect(await segmentsOf(run)).toHaveLength(1);
  });
});
