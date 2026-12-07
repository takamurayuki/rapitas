/**
 * workflow-stage-limit.integration.test
 *
 * Task 1824 through the real runner path (see workflow-stage-limit.test-harness): a hung stage is
 * cleared, observed through the runner registry, the execution ledger, the task execution lock, the
 * queue row and the restart snapshot. A failing requeue write is in
 * workflow-stage-limit.requeue.integration.test.
 */
import { describe, expect, test } from 'bun:test';
import {
  agentSpawn,
  armedLimits,
  claims,
  createRestartSnapshotReader,
  db,
  decideBoundaryRestart,
  expireStageLimit,
  free,
  gate,
  getTaskExecutionLockOwner,
  held,
  itemId,
  itemRow,
  ledger,
  readRestartSnapshot,
  resetRestartWaitCache,
  restartQueueDepth,
  setAgentRun,
  sleep,
  stageBody,
  start,
  startInside,
  taskId,
  until,
  writeRestartWaitState,
} from './workflow-stage-limit.test-harness';

// Imported here, not in the harness: only a test file may reach from services into routes.
// Dynamic, so the harness has installed its module mocks first.
const { getAgentSystemSnapshot } = await import('../../routes/agents/system/agent-system-router');

describe('a hung preparation stage is cleared through the real runner path', () => {
  test.each(['preflight', 'plan-guard', 'context'])(
    '%s: item queued without spending a retry, reason recorded, every claim released',
    async (stage) => {
      const { done } = await startInside(stage);
      expect(claims()).toEqual(held());

      expireStageLimit();
      await done;

      const row = await itemRow();
      expect(row.status).toBe('queued');
      expect(row.retryCount).toBe(0);
      expect(row.errorMessage).toContain(`"${stage}"`);
      expect(row.errorMessage).toMatch(/stuck for \d+ms/);
      expect(claims()).toEqual(free);
      expect(agentSpawn).not.toHaveBeenCalled();
    },
  );

  test('the stale stage finishing late neither spawns an agent nor touches the newer run', async () => {
    const stale = await startInside('context');
    expireStageLimit();
    await stale.done;

    // The queue takes the item again, and this time the agent really starts.
    stageBody.clear();
    const agent = gate();
    setAgentRun(() => agent.wait);
    await db.workflowQueueItem.update({
      where: { id: itemId },
      data: { status: 'running', startedAt: new Date(Date.now() + 1000) },
    });
    const newer = await start();
    await until(() => agentSpawn.mock.calls.length === 1);
    const owner = getTaskExecutionLockOwner(taskId);

    stale.release();
    await sleep(100);

    expect(agentSpawn).toHaveBeenCalledTimes(1);
    expect(claims()).toEqual(held());
    expect(getTaskExecutionLockOwner(taskId)).toBe(owner);
    expect((await itemRow()).status).toBe('running');
    agent.open();
    await newer.done;
  });
});

describe('what the limit must not clear', () => {
  test('stages that finish inside the limit leave no limit armed and let the agent run', async () => {
    const { done, release } = await startInside('context');
    expect(armedLimits.size).toBe(1);
    release();
    await done;
    expect(armedLimits.size).toBe(0);
    expect(agentSpawn).toHaveBeenCalledTimes(1);
    expect((await itemRow()).status).toBe('completed');
  });

  test('no stage limit is armed over a running agent, so its claims stay', async () => {
    const agent = gate();
    setAgentRun(() => agent.wait);
    const { done } = await start();
    await until(() => agentSpawn.mock.calls.length === 1);

    expect(armedLimits.size).toBe(0);
    expect(claims()).toEqual(held());
    expect((await itemRow()).status).toBe('running');
    agent.open();
    await done;
    expect((await itemRow()).status).toBe('completed');
  });

  test('no limit is armed over the long-waiting overlap-guard', async () => {
    const { done, release } = await startInside('overlap-guard');
    expect(armedLimits.size).toBe(0);
    expect(claims()).toEqual(held());
    release();
    await done;
    expect((await itemRow()).status).toBe('completed');
  });
});

describe('a restart wait is not held by a hung preparation', () => {
  /** The inputs the boundary restart reads, from the real snapshot readers. */
  async function restartDecision(reader = readRestartSnapshot) {
    const snapshot = await reader(getAgentSystemSnapshot);
    return decideBoundaryRestart({
      aheadCount: 1,
      isShuttingDown: snapshot.isShuttingDown,
      activeExecutions: snapshot.activeExecutions,
      runningExecutions: snapshot.runningExecutions,
      queueDepth: restartQueueDepth(snapshot),
      auxChildren: 0,
      isMerging: false,
      msSinceLastRestart: null,
      minRestartIntervalMs: 0,
      msSinceLastUiActivity: null,
      uiQuietMs: 0,
      deferCount: 0,
      maxDeferrals: 0,
    });
  }
  const beginWait = () => {
    writeRestartWaitState({ phase: 'waiting', waitStartedAt: Date.now(), resumeThemeIds: [] });
    resetRestartWaitCache();
  };
  const hang = async () => {
    const running = await startInside('context');
    beginWait();
    return running;
  };

  test('held while the stage hangs, free to restart once the limit has passed', async () => {
    const { done } = await hang();
    expect(await restartDecision()).toMatchObject({ action: 'wait', reason: 'active-executions' });

    expireStageLimit();
    await done;

    // The item is back in the queue, and the wait itself keeps it from counting.
    expect((await itemRow()).status).toBe('queued');
    expect(await restartDecision()).toMatchObject({ action: 'restart', reason: 'ok' });
  });

  test('an unreadable snapshot keeps the raw count; the next read after the limit restarts', async () => {
    const { done } = await hang();
    const broken = createRestartSnapshotReader({
      loadDb: async () => {
        throw new Error('db down');
      },
      warn: () => {},
    });
    expect(await restartDecision(broken)).toMatchObject({ reason: 'active-executions' });
    expireStageLimit();
    await done;
    expect(await restartDecision(broken)).toMatchObject({ action: 'restart' });
  });

  test('another registration of the same task still holds the restart', async () => {
    const { done } = await hang();
    const release = ledger.registerExecution(taskId);
    expireStageLimit();
    await done;
    expect(await restartDecision()).toMatchObject({ reason: 'active-executions' });
    release();
    expect(await restartDecision()).toMatchObject({ action: 'restart' });
  });
});
