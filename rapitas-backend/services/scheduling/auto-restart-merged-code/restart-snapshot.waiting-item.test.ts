/**
 * restart-snapshot.waiting-item.test
 *
 * 2026-12-04 の形: 再起動待ち中に、実行していない登録と `running` の順番待ち項目が
 * 残り、別のタスクの `queued` 項目は待ちのせいで進めない。再起動の判定まで通して、
 * 30 分で終われる形と、実行がある間は待つ形を 1 つの表で固定する。
 */
import { describe, expect, test } from 'bun:test';
import type { ActiveExecutionEntry } from '../../agents/resumable-execution/current-active-task-ids';
import { decideBoundaryRestart } from './boundary-policy';
import {
  SUBSTANCELESS_GRACE_MS,
  createRestartSnapshotReader,
  type RestartSnapshotDeps,
} from './restart-snapshot';

interface Shape {
  /** AgentExecution row of the waiting task. */
  execution?: 'running' | 'pending';
  /** Live cli-agent children (null: task unknown). */
  children?: Array<number | null>;
}

/** Task 5 waits with a `running` item; the restart decision after `elapsedMs`. */
async function decideAfter(elapsedMs: number, { execution, children = [] }: Shape) {
  let now = 1_000_000;
  const registeredAt = '2026-12-04T09:55:00.000Z';
  const entries: ActiveExecutionEntry[] = [
    {
      id: -5,
      sources: [
        { source: 'runner', registeredAt },
        { source: 'ledger', registeredAt },
      ],
    },
  ];
  const rows = execution ? [{ id: 11, status: execution, session: { config: { taskId: 5 } } }] : [];
  const reader = createRestartSnapshotReader({
    diagnose: async () => ({ collectedAt: new Date(now).toISOString(), entries }),
    loadDb: async () =>
      ({
        agentExecution: {
          findMany: async ({ where }: { where: { status?: string } }) =>
            rows.filter((row) => !where.status || row.status === where.status),
        },
        // The waiting task's own item; it must not count as a running execution.
        workflowQueueItem: { findMany: async () => [{ taskId: 5 }] },
      }) as unknown as Awaited<ReturnType<RestartSnapshotDeps['loadDb']>>,
    listCliChildTaskIds: () => children,
    now: () => now,
    warn: () => {},
  });
  const readBase = async () => ({
    activeExecutions: entries.length,
    activeExecutionsDegraded: false,
    // The gate counts `running` and `pending` rows.
    runningExecutions: rows.length,
  });
  await reader(readBase);
  now += elapsedMs;
  const snapshot = await reader(readBase);
  return decideBoundaryRestart({
    aheadCount: 8,
    isShuttingDown: false,
    activeExecutions: snapshot.activeExecutions,
    runningExecutions: snapshot.runningExecutions,
    // The other task's item is `queued`; during a restart wait it is not dispatchable.
    queueDepth: 0,
    auxChildren: children.length,
    isMerging: false,
    msSinceLastRestart: null,
    minRestartIntervalMs: 0,
    msSinceLastUiActivity: null,
    uiQuietMs: 0,
    deferCount: 0,
    maxDeferrals: 0,
    mergeHeldMs: 0,
    mergeHoldMaxMs: 0,
    uiHoldOpen: false,
  });
}

describe('running の順番待ち項目だけでは再起動待ちを続けない', () => {
  test('実行行も CLI 子も無い登録は 30 分で数えなくなり restart', async () => {
    expect(await decideAfter(SUBSTANCELESS_GRACE_MS, {})).toMatchObject({ action: 'restart' });
  });

  test.each<[string, Shape, number, string]>([
    [
      'running の実行行がある',
      { execution: 'running' },
      SUBSTANCELESS_GRACE_MS * 3,
      'active-executions',
    ],
    [
      'pending の実行行がある',
      { execution: 'pending' },
      SUBSTANCELESS_GRACE_MS * 3,
      'running-executions',
    ],
    [
      'タスクの CLI 子が生きている',
      { children: [5] },
      SUBSTANCELESS_GRACE_MS * 3,
      'active-executions',
    ],
    [
      'タスク不明の CLI 子が生きている',
      { children: [null] },
      SUBSTANCELESS_GRACE_MS * 3,
      'active-executions',
    ],
    ['猶予の 1 秒前', {}, SUBSTANCELESS_GRACE_MS - 1000, 'active-executions'],
  ])('%s → wait のまま', async (_label, shape, elapsed, reason) => {
    expect(await decideAfter(elapsed, shape)).toMatchObject({ action: 'wait', reason });
  });
});
