/**
 * advance-tick-halving.sqlite.test-support
 *
 * Task 1683 fixture: the selection-reuse SQLite database and mocks, but with the
 * REAL open-PR lookup restored (its query is what is measured), and the history
 * of a long-running installation seeded on top of the busy theme. The seeded
 * open PRs belong to another repository's theme, so no `gh` process is spawned.
 * The sizes below were fixed before measuring; do not tune them to a result.
 */
import { mock } from 'bun:test';
import { join } from 'node:path';

// NOTE: stubbed first so loading the real PR cache never constructs the real
// database client; the selection-reuse support re-mocks it with the test one.
mock.module('../../../../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: async () => {},
}));
// NOTE: copied BEFORE the selection-reuse support mocks the module — bun patches
// the loaded namespace in place, so a mere reference would become the mock.
const realOpenPrCache = { ...(await import('../../open-pr-files-cache')) };
const { db, repoDir } = await import('./selection-reuse.sqlite.test-support');
const seed = await import('./selection-reuse.sqlite.seed.test-support');
mock.module('../../open-pr-files-cache', () => realOpenPrCache);

export { db, repoDir, seed };

/** 同じ固定データで比較する照会のモード。 */
export type ReadMode = 'before' | 'after';

/**
 * 初回と定常の測定を分け、各モードの定常値を20件ずつ集める。
 * @param prepare - モード切り替えとキャッシュなしの初回測定
 * @param measure - 定常の見回り1回
 * @returns 初回と定常の全測定値（失敗は呼び出し元へ伝播）
 */
export async function measurePairedTicks<T>(
  prepare: (mode: ReadMode) => Promise<T>,
  measure: () => Promise<T>,
): Promise<{ samples: Record<ReadMode, T[]>; first: Record<ReadMode, T[]> }> {
  const samples: Record<ReadMode, T[]> = { before: [], after: [] };
  const first: Record<ReadMode, T[]> = { before: [], after: [] };
  // 10回ずつの塊では、時間帯によるホスト負荷の差がモード差に混ざる。
  // 隣接する対にし、常に同じモードが先行する偏りも打ち消す。
  for (let pair = 0; pair < 20; pair++) {
    const order: ReadMode[] = pair % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
    for (const mode of order) {
      // 除外IDが変わると指紋も変わるため、切り替えのたびに準備する。
      first[mode].push(await prepare(mode));
      samples[mode].push(await measure());
    }
  }
  return { samples, first };
}

/** Fixed sizes of the seeded history. */
export const HISTORY = {
  doneTasks: 1_500,
  transitionsPerTask: 10,
  activityLogs: 10_000,
  closedPrs: 1_500,
  openPrs: 3,
} as const;

const DONE_BASE = 100_000;
const CHUNK = 500;

async function inChunks<T>(rows: T[], write: (chunk: T[]) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) await write(rows.slice(i, i + CHUNK));
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

/** Rows this fixture writes that the shared reset does not clear. */
export async function resetHistory(): Promise<void> {
  await db.gitHubPullRequest.deleteMany();
  await db.gitHubIntegration.deleteMany();
  await seed.resetDatabase();
}

/**
 * Create the GitHub integration PR rows belong to.
 *
 * @returns Integration id / 連携のID
 */
export async function seedIntegration(): Promise<number> {
  const row = await db.gitHubIntegration.create({
    data: { repositoryUrl: 'https://example.invalid/o/r', repositoryName: 'r', ownerName: 'o' },
  });
  return row.id;
}

/**
 * Create one PR row linked to a task.
 *
 * @param integrationId - Integration / 連携のID
 * @param prNumber - PR number / PR番号
 * @param linkedTaskId - Task, or null / 紐づくタスク
 * @param state - PR state / 状態
 */
export function prRow(
  integrationId: number,
  prNumber: number,
  linkedTaskId: number | null,
  state: 'open' | 'closed' = 'open',
) {
  return {
    integrationId,
    prNumber,
    linkedTaskId,
    state,
    title: 'pr',
    headBranch: `feature/t${prNumber}`,
    baseBranch: 'develop',
    authorLogin: 'bot',
    url: `https://example.invalid/o/r/pull/${prNumber}`,
    lastSyncedAt: new Date(0),
  };
}

/**
 * Add the finished work of a long-running theme: done tasks with transitions,
 * queue items and executions, activity logs, closed PRs, and a few open PRs on
 * another repository.
 *
 * @param themeId - The busy theme / 対象テーマ
 */
export async function seedHistory(themeId: number): Promise<void> {
  const done = range(HISTORY.doneTasks).map((i) => DONE_BASE + i);
  const at = new Date('2026-01-01T00:00:00Z');
  await inChunks(done, (ids) =>
    db.task.createMany({
      data: ids.map((id) => ({
        id,
        title: 'done',
        themeId,
        status: 'done',
        workflowStatus: 'completed',
        createdAt: at,
      })),
    }),
  );
  const transitions = done.flatMap((taskId) =>
    range(HISTORY.transitionsPerTask).map((i) => ({
      taskId,
      toStatus: 'completed',
      actor: 'system',
      cause: `history:${i}`,
      createdAt: at,
    })),
  );
  await inChunks(transitions, (data) => db.workflowTransition.createMany({ data }));
  await inChunks(done, (ids) =>
    db.workflowQueueItem.createMany({
      data: ids.map((taskId) => ({ taskId, themeId, status: 'completed', completedAt: at })),
    }),
  );
  await inChunks(done, (ids) =>
    db.developerModeConfig.createMany({ data: ids.map((id) => ({ id, taskId: id })) }),
  );
  await inChunks(done, (ids) =>
    db.agentSession.createMany({
      data: ids.map((id) => ({ id, configId: id, status: 'completed' })),
    }),
  );
  await inChunks(done, (ids) =>
    db.agentExecution.createMany({
      data: ids.map((id) => ({
        sessionId: id,
        command: 'implement',
        status: 'completed',
        completedAt: at,
      })),
    }),
  );
  await inChunks(range(HISTORY.activityLogs), (ids) =>
    db.activityLog.createMany({ data: ids.map(() => ({ action: 'history', createdAt: at })) }),
  );

  const integrationId = await seedIntegration();
  await inChunks(range(HISTORY.closedPrs), (ids) =>
    db.gitHubPullRequest.createMany({
      data: ids.map((i) => prRow(integrationId, i + 1, DONE_BASE + i, 'closed')),
    }),
  );
  const other = await db.theme.create({
    data: { name: 'other', isDevelopment: true, workingDirectory: join(repoDir, '..', 'other') },
  });
  for (let i = 0; i < HISTORY.openPrs; i++) {
    const task = await seed.seedTask(other.id, { status: 'done', workflowStatus: 'completed' });
    await db.gitHubPullRequest.create({
      data: prRow(integrationId, HISTORY.closedPrs + i + 1, task),
    });
  }
}
