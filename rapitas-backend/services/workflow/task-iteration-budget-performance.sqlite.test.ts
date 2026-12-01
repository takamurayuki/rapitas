/**
 * task-iteration-budget-performance.sqlite.test
 *
 * タスク1694。稼働に近い件数と行の大きさを一時SQLiteに投入し、実行中2件の
 * 見回りを想定した iteration_budget 段階を、変更前の写しと現行で比べる。
 * 件数はコード内の実測記録（実行4,087件、タスク653件）を目安にした。行の
 * 大きさは稼働中のDBで確かめていない仮定。時間を測るので単独で実行する。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  raw,
  warnings,
  settleNotices,
  takeOperations,
  explainExecutionReads,
  disposeDatabase,
  useDefaultBudgetEnv,
  type RecordedOperation,
} from './task-iteration-budget.sqlite.test-support';

const { resolveIterationBudgetForTask } = await import('./task-iteration-budget');
const { resolveIterationBudgetForTaskLegacy } =
  await import('./task-iteration-budget-legacy.sqlite.test-support');
const { measureTickStages, timeStage } = await import('./auto-run/tick/tick-stage-timer');

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PAIRS = 20;
const GUARDS = { themeAutoRunEnabled: true };
type Mode = 'before' | 'after';
const JUDGE = {
  before: resolveIterationBudgetForTaskLegacy,
  after: resolveIterationBudgetForTask,
};

const targets: number[] = [];
const restoreEnv = useDefaultBudgetEnv();

/** A task with its developer-mode config and `sessions` sessions. */
async function taskWithSessions(sessions: number) {
  const task = await raw.task.create({
    data: { title: 't', workflowStatus: 'plan_approved', createdAt: new Date(NOW - 720 * HOUR) },
  });
  const cfg = await raw.developerModeConfig.create({ data: { taskId: task.id } });
  const ids: number[] = [];
  for (let i = 0; i < sessions; i++) {
    ids.push((await raw.agentSession.create({ data: { configId: cfg.id } })).id);
  }
  return { taskId: task.id, sessionIds: ids };
}

async function seed(): Promise<void> {
  const others: Array<{ taskId: number; sessionIds: number[] }> = [];
  for (let i = 0; i < 700; i++) others.push(await taskWithSessions(1));
  const small = { command: 'c'.repeat(2_048), output: 'o'.repeat(4_096) };
  for (let from = 0; from < 5_000; from += 500) {
    await raw.agentExecution.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({
        ...small,
        sessionId: others[(from + i) % others.length]!.sessionIds[0]!,
        startedAt: new Date(NOW - (from + i) * MINUTE),
        costUsd: 0.1,
      })),
    });
  }

  const big = {
    command: 'c'.repeat(8_192),
    output: 'o'.repeat(204_800),
    artifacts: 'a'.repeat(2_048),
  };
  for (let t = 0; t < 2; t++) {
    const { taskId, sessionIds } = await taskWithSessions(4);
    targets.push(taskId);
    await raw.agentExecution.createMany({
      // 40 runs, the last 4 inside the window that the retry below opens.
      data: Array.from({ length: 40 }, (_, i) => ({
        ...big,
        sessionId: sessionIds[i % 4]!,
        claudeSessionId: `s-${taskId}-${i}`,
        costUsd: 0.5,
        startedAt: new Date(i < 4 ? NOW - (i + 1) * 10 * MINUTE : NOW - (24 + i) * HOUR),
      })),
    });
    await raw.workflowTransition.createMany({
      // fromStatus stays null so the recent rows never count as stagnation.
      data: Array.from({ length: 300 }, (_, i) => ({
        taskId,
        toStatus: 'plan_approved',
        actor: 'system',
        cause: 'phase_completed',
        createdAt: new Date(i < 20 ? NOW - (i + 1) * 2 * MINUTE : NOW - (3 + i) * HOUR),
      })),
    });
    await raw.workflowTransition.createMany({
      data: [
        {
          taskId,
          toStatus: 'plan_approved',
          actor: 'system',
          cause: 'task_retried',
          createdAt: new Date(NOW - 2 * HOUR),
        },
        {
          taskId,
          toStatus: 'plan_approved',
          actor: 'system',
          cause: 'task_spend_notice',
          metadata: JSON.stringify({ tier: 15 }),
          createdAt: new Date(NOW - 100 * HOUR),
        },
      ],
    });
  }

  // 20,000 transitions in total, including the two targets' 604.
  for (let from = 0; from < 19_396; from += 500) {
    await raw.workflowTransition.createMany({
      data: Array.from({ length: Math.min(500, 19_396 - from) }, (_, i) => ({
        taskId: others[(from + i) % others.length]!.taskId,
        toStatus: 'plan_approved',
        actor: 'system',
        cause: 'phase_completed',
        createdAt: new Date(NOW - (from + i) * MINUTE),
      })),
    });
  }
  for (let from = 0; from < 20_000; from += 1_000) {
    await raw.activityLog.createMany({
      data: Array.from({ length: 1_000 }, (_, i) => ({
        taskId: others[(from + i) % others.length]!.taskId,
        action: 'task_updated',
      })),
    });
  }
}

beforeAll(seed, 600_000);
afterAll(async () => {
  restoreEnv();
  await disposeDatabase();
});

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** One tick over both running tasks; returns the stage's self time. */
async function stageMs(mode: Mode): Promise<number> {
  const report = await measureTickStages(1, async () => {
    for (const taskId of targets) {
      const state = await timeStage('iteration_budget', () => JUDGE[mode](taskId, GUARDS, NOW));
      expect(state.shouldHalt).toBe(false);
    }
  });
  await settleNotices();
  return report.selfMs.iteration_budget ?? 0;
}

/** One judgement plus its notice, to completion. */
async function completionMs(mode: Mode): Promise<number> {
  const t0 = performance.now();
  await JUDGE[mode](targets[0]!, GUARDS, NOW);
  await settleNotices();
  return performance.now() - t0;
}

/** Operations of one judgement (notice included), grouped by model.operation. */
function queryTable(ops: RecordedOperation[]): string[] {
  return ops.map(
    (o, i) => `| ${i + 1} | ${o.model}.${o.operation} | ${o.ms.toFixed(1)} | ${o.rows} |`,
  );
}

describe('反復予算判定の性能（実行中2件）', () => {
  test('段階時間の中央値は変更前の半分以下で、通知を含む完了時間は増えない', async () => {
    // Warm-up, not measured.
    await stageMs('before');
    await stageMs('after');

    const counts = {
      tasks: await raw.task.count(),
      executions: await raw.agentExecution.count(),
      transitions: await raw.workflowTransition.count(),
      activityLogs: await raw.activityLog.count(),
    };
    console.log(`投入データ: ${JSON.stringify(counts)}`);
    for (const mode of ['before', 'after'] as const) {
      takeOperations();
      await JUDGE[mode](targets[0]!, GUARDS, NOW);
      await settleNotices();
      const ops = takeOperations();
      console.log([`${mode}: | # | 問い合わせ | ms | 返却行数 |`, ...queryTable(ops)].join('\n'));
      const plans = await explainExecutionReads(async () => {
        await JUDGE[mode](targets[0]!, GUARDS, NOW);
        await settleNotices();
      });
      console.log([`${mode}: EXPLAIN QUERY PLAN (AgentExecution)`, ...plans].join('\n'));
    }

    const stage: Record<Mode, number[]> = { before: [], after: [] };
    const completion: Record<Mode, number[]> = { before: [], after: [] };
    const cpu: Record<Mode, number> = { before: 0, after: 0 };
    for (let pair = 0; pair < PAIRS; pair++) {
      const order: Mode[] = pair % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
      for (const mode of order) {
        const start = process.cpuUsage();
        stage[mode].push(await stageMs(mode));
        const used = process.cpuUsage(start);
        cpu[mode] += (used.user + used.system) / 1_000;
        completion[mode].push(await completionMs(mode));
      }
    }
    takeOperations();

    const row = (label: string, v: Record<Mode, number>) =>
      `| ${label} | ${v.before.toFixed(1)} | ${v.after.toFixed(1)} | ${(v.after / v.before).toFixed(3)} |`;
    const stageMedian = { before: median(stage.before), after: median(stage.after) };
    const completionMedian = {
      before: median(completion.before),
      after: median(completion.after),
    };
    console.log(
      [
        '| 指標（ms） | 変更前 | 変更後 | 比 |',
        '| --- | --- | --- | --- |',
        row(`段階時間の中央値（${PAIRS}対）`, stageMedian),
        row('完了時間の中央値（判定1回と通知）', completionMedian),
        row('CPU時間の合計（参考、判定外）', cpu),
      ].join('\n'),
    );

    expect(warnings.filter((w) => w.includes('Read failed'))).toHaveLength(0);
    // A stage that never ran would pass the comparison on 0 <= 0.
    expect(stageMedian.before).toBeGreaterThan(0);
    expect(stageMedian.after).toBeGreaterThan(0);
    expect(stageMedian.after).toBeLessThanOrEqual(stageMedian.before / 2);
    expect(completionMedian.after).toBeLessThanOrEqual(completionMedian.before);
  }, 600_000);
});
