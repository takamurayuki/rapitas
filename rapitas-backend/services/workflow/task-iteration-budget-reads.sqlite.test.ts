/**
 * task-iteration-budget-reads.sqlite.test
 *
 * タスク1694。実SQLiteで、一度判定した後にデータを変え、次の判定が変更前の
 * 写しと同じになることを確かめる。共有した読み取りの失敗と割り込みも見る。
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  raw,
  warnings,
  settleNotices,
  takeOperations,
  setAfterOperation,
  disposeDatabase,
  useDefaultBudgetEnv,
} from './task-iteration-budget.sqlite.test-support';

const { resolveIterationBudgetForTask } = await import('./task-iteration-budget');
const { resolveIterationBudgetForTaskLegacy } =
  await import('./task-iteration-budget-legacy.sqlite.test-support');
const { readBudgetExecutionFacts } = await import('./task-iteration-budget-reads');

const NOW = Date.now();
const HOUR = 3_600_000;
const GUARDS = { themeAutoRunEnabled: true };
const ago = (hours: number) => new Date(NOW - hours * HOUR);

let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = useDefaultBudgetEnv();
  // High enough that no notice row is written between two judgements.
  process.env.RAPITAS_TASK_SPEND_NOTICE_USD = '100000';
});
afterEach(async () => {
  setAfterOperation(null);
  await settleNotices();
  takeOperations();
  warnings.length = 0;
  restoreEnv();
});
afterAll(disposeDatabase);

async function newTask(workflowStatus = 'plan_approved') {
  const task = await raw.task.create({
    data: { title: 't', workflowStatus, createdAt: ago(720) },
  });
  const cfg = await raw.developerModeConfig.create({ data: { taskId: task.id } });
  const session = await raw.agentSession.create({ data: { configId: cfg.id } });
  return { taskId: task.id, sessionId: session.id, configId: cfg.id };
}

type Run = { startedAt?: Date | null; costUsd?: number; command?: string; claude?: string };

const addRun = (sessionId: number, run: Run = {}) =>
  raw.agentExecution.create({
    data: {
      sessionId,
      command: run.command ?? 'implement',
      startedAt: run.startedAt === undefined ? ago(1) : run.startedAt,
      costUsd: run.costUsd ?? 0,
      claudeSessionId: run.claude ?? null,
    },
  });

const addRuns = async (sessionId: number, count: number, run: Run = {}) => {
  for (let i = 0; i < count; i++) await addRun(sessionId, run);
};

const addTransition = (
  taskId: number,
  cause: string,
  createdAt: Date,
  extra: { fromStatus?: string; toStatus?: string; metadata?: string } = {},
) =>
  raw.workflowTransition.create({
    data: {
      taskId,
      cause,
      createdAt,
      actor: 'system',
      toStatus: extra.toStatus ?? 'plan_approved',
      fromStatus: extra.fromStatus ?? null,
      metadata: extra.metadata,
    },
  });

/** The current judgement, asserted equal to the pre-change one on the same data. */
async function judge(taskId: number, nowMs = NOW) {
  const before = await resolveIterationBudgetForTaskLegacy(taskId, GUARDS, nowMs);
  const after = await resolveIterationBudgetForTask(taskId, GUARDS, nowMs);
  await settleNotices();
  expect(warnings.filter((w) => w.includes('Read failed'))).toHaveLength(0);
  expect(after).toEqual(before);
  return after;
}

describe('一度判定した後の変化は次の判定に現れる', () => {
  test('実行の追加で試行の上限に達する', async () => {
    const { taskId, sessionId } = await newTask();
    await addRuns(sessionId, 7);
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await addRun(sessionId);
    expect((await judge(taskId)).haltReason).toBe('budget_attempts_exceeded');
  });

  test('既存行の costUsd の更新', async () => {
    const { taskId, sessionId } = await newTask();
    const run = await addRun(sessionId, { costUsd: 1 });
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await raw.agentExecution.update({ where: { id: run.id }, data: { costUsd: 25 } });
    expect((await judge(taskId)).haltReason).toBe('budget_cost_exceeded');
  });

  test('既存行の executionTimeMs の更新で時間の予算を超える', async () => {
    const { taskId, sessionId } = await newTask();
    const run = await addRun(sessionId, { startedAt: ago(30) });
    const done = { status: 'completed', completedAt: ago(1), executionTimeMs: 23 * HOUR };
    await raw.agentExecution.update({ where: { id: run.id }, data: done });
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await raw.agentExecution.update({
      where: { id: run.id },
      data: { executionTimeMs: 24 * HOUR },
    });
    expect((await judge(taskId)).haltReason).toBe('budget_time_exceeded');
  });

  test('往復する遷移の追加で進展なし', async () => {
    const { taskId, sessionId } = await newTask();
    await addRuns(sessionId, 3);
    expect((await judge(taskId)).shouldHalt).toBe(false);
    const steps = [
      ['in_progress', 'verify_done', 'file_saved:verify'],
      ['verify_done', 'in_progress', 'file_saved:impl'],
      ['in_progress', 'verify_done', 'file_saved:verify'],
      ['verify_done', 'in_progress', 'file_saved:impl'],
    ] as const;
    for (const [i, [fromStatus, toStatus, cause]] of steps.entries()) {
      await addTransition(taskId, cause, new Date(NOW - (10 - i) * 60_000), {
        fromStatus,
        toStatus,
      });
    }
    expect((await judge(taskId)).haltReason).toBe('no_progress');
  });

  test('データが同じでも時間が経過すれば超過する', async () => {
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { startedAt: ago(23) });
    expect((await judge(taskId)).shouldHalt).toBe(false);
    expect((await judge(taskId, NOW + 2 * HOUR)).haltReason).toBe('budget_time_exceeded');
  });

  test('窓のリセットで停止が解ける', async () => {
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { costUsd: 26, startedAt: ago(3) });
    expect((await judge(taskId)).haltReason).toBe('budget_cost_exceeded');
    await addTransition(taskId, 'task_retried', ago(2));
    expect((await judge(taskId)).shouldHalt).toBe(false);
  });

  test('予算上書きの追加で停止が解ける', async () => {
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { costUsd: 26 });
    expect((await judge(taskId)).haltReason).toBe('budget_cost_exceeded');
    await addTransition(taskId, 'task_budget_override', ago(1), {
      metadata: JSON.stringify({ budgetUsd: 100 }),
    });
    expect((await judge(taskId)).shouldHalt).toBe(false);
  });
});

describe('行の数え方は変更前と同じ', () => {
  test('敵対レビューの費用行は試行に数えず、費用には含める', async () => {
    const { taskId, sessionId } = await newTask();
    await addRuns(sessionId, 7);
    await addRun(sessionId, { command: 'adversarial-review', costUsd: 1 });
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await addRun(sessionId, { command: 'adversarial-review', costUsd: 24 });
    expect((await judge(taskId)).haltReason).toBe('budget_cost_exceeded');
  });

  test('startedAt が null の行は窓内として数える', async () => {
    const { taskId, sessionId } = await newTask();
    await addRuns(sessionId, 7);
    await addRun(sessionId, { startedAt: null });
    expect((await judge(taskId)).haltReason).toBe('budget_attempts_exceeded');
  });

  test('窓の起点と同じ時刻の行は窓内、1ms前の行は窓外', async () => {
    const { taskId, sessionId } = await newTask();
    const start = ago(2);
    await addTransition(taskId, 'task_retried', start);
    await addRun(sessionId, { startedAt: start, costUsd: 25 });
    await addRun(sessionId, { startedAt: new Date(start.getTime() - 1), costUsd: 100 });
    const facts = await readBudgetExecutionFacts(taskId, start);
    expect(facts).toMatchObject({ spentUsd: 25, lifetimeSpentUsd: 125, attemptsInWindow: 1 });
    expect((await judge(taskId)).haltReason).toBe('budget_cost_exceeded');
  });

  test('窓より前に始まった累積費用は増分だけを数える', async () => {
    const { taskId, sessionId } = await newTask();
    await addTransition(taskId, 'task_retried', ago(2));
    await addRun(sessionId, { claude: 'chain', costUsd: 24, startedAt: ago(3) });
    await addRun(sessionId, { claude: 'chain', costUsd: 26, startedAt: ago(1) });
    expect((await judge(taskId)).shouldHalt).toBe(false);
  });

  test('他タスクの行は数えず、複数 session の行は数える', async () => {
    const { taskId, sessionId, configId } = await newTask();
    const other = await newTask();
    await addRuns(other.sessionId, 20, { costUsd: 50 });
    const second = await raw.agentSession.create({ data: { configId } });
    await addRuns(sessionId, 4);
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await addRuns(second.id, 4);
    expect((await judge(taskId)).haltReason).toBe('budget_attempts_exceeded');
  });

  test('config なし・session なし・実行0件は停止しない', async () => {
    const bare = await raw.task.create({ data: { title: 't', createdAt: ago(720) } });
    expect((await judge(bare.id)).shouldHalt).toBe(false);
    await raw.developerModeConfig.create({ data: { taskId: bare.id } });
    expect((await judge(bare.id)).shouldHalt).toBe(false);
    expect((await judge((await newTask()).taskId)).shouldHalt).toBe(false);
    expect(await readBudgetExecutionFacts(bare.id, ago(1))).toEqual({
      spentUsd: 0,
      lifetimeSpentUsd: 0,
      attemptsInWindow: 0,
      timedRows: [],
    });
  });
});

describe('時間の軸の配線', () => {
  /** 再開して実行中の行: 区間の記録が無ければ 1h、あれば 1h + 23h。 */
  async function resumedRun() {
    const { taskId, sessionId } = await newTask();
    const run = await addRun(sessionId, { startedAt: ago(63) });
    await raw.agentExecution.update({
      where: { id: run.id },
      data: { status: 'running', executionTimeMs: HOUR, heartbeatAt: ago(0) },
    });
    return { taskId, executionId: run.id };
  }

  test('区間の記録が停止判定まで届く', async () => {
    const { taskId, executionId } = await resumedRun();
    expect((await judge(taskId)).shouldHalt).toBe(false);
    await raw.activityLog.create({
      data: {
        taskId,
        action: 'agent_execution.segment_started',
        metadata: JSON.stringify({
          executionId,
          segmentStartMs: ago(23).getTime(),
          carriedMs: HOUR,
          baseMs: HOUR,
        }),
      },
    });
    expect((await judge(taskId)).haltReason).toBe('budget_time_exceeded');
  });

  test('上限値が予算未満なら区間を読まない', async () => {
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { startedAt: ago(2) });
    takeOperations();
    await resolveIterationBudgetForTask(taskId, GUARDS, NOW);
    await settleNotices();
    const segmentReads = takeOperations().filter(
      (o) => o.model === 'ActivityLog' && JSON.stringify(o.args).includes('segment_started'),
    );
    expect(segmentReads).toHaveLength(0);
  });
});

describe('共有した読み取り', () => {
  test('AgentExecution の読み取りは2件で、通知は同じ生涯費用を受け取る', async () => {
    process.env.RAPITAS_TASK_SPEND_NOTICE_USD = '15';
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { costUsd: 17, startedAt: ago(3) });
    await addTransition(taskId, 'task_retried', ago(2));
    takeOperations();
    await resolveIterationBudgetForTask(taskId, GUARDS, NOW);
    await settleNotices();
    const executionReads = takeOperations().filter((o) => o.model === 'AgentExecution');
    expect(executionReads).toHaveLength(2);
    const notice = await raw.workflowTransition.findFirstOrThrow({
      where: { taskId, cause: 'task_spend_notice' },
    });
    expect(JSON.parse(notice.metadata!)).toEqual({ tier: 15, lifetimeUsd: 17 });
  });

  test('実行行の読み取り直後に入ったレビュー費用行は、その回の試行数を増やさない', async () => {
    const { taskId, sessionId } = await newTask();
    await addRuns(sessionId, 3);
    let inserted = false;
    setAfterOperation(async ({ model, args }) => {
      const select = (args as { select?: { costUsd?: boolean } }).select;
      if (inserted || model !== 'AgentExecution' || !select?.costUsd) return;
      inserted = true;
      await addRun(sessionId, { command: 'adversarial-review' });
    });
    const facts = await readBudgetExecutionFacts(taskId, ago(2));
    expect(inserted).toBe(true);
    expect(facts.attemptsInWindow).toBe(3);
  });

  test.each([
    ['実行行', (a: { select?: { costUsd?: boolean } }) => a.select?.costUsd === true],
    ['レビュー費用行', (a: { where?: { command?: string } }) => a.where?.command !== undefined],
  ])('%sの読み取りが失敗したら停止せず、通知も送らない', async (_label, matches) => {
    process.env.RAPITAS_TASK_SPEND_NOTICE_USD = '15';
    const { taskId, sessionId } = await newTask();
    await addRun(sessionId, { costUsd: 100 });
    setAfterOperation(async ({ model, args }) => {
      if (model === 'AgentExecution' && matches(args as never)) throw new Error('db down');
    });
    expect(await resolveIterationBudgetForTask(taskId, GUARDS, NOW)).toEqual({
      shouldHalt: false,
    });
    await settleNotices();
    expect(warnings.some((w) => w.includes('Read failed'))).toBe(true);
    expect(await raw.workflowTransition.count({ where: { taskId } })).toBe(0);
  });
});
