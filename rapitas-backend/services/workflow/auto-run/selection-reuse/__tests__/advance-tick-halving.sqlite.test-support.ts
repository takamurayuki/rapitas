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

/** Plan files of the running head, and files no running task declares. */
export const RUN = ['src/run/a.ts'];
export const FREE = ['src/free/b.ts'];

const TASK_KEYS = new Set(['task', 'taskId', 'selected']);

/**
 * Replace task ids with their position so runs on fresh rows compare.
 *
 * @param value - Result or events / 比較する値
 * @param ids - Seeded ids in a fixed order / 作成順のID
 * @returns The value with ids replaced by `T<position>` / IDを置き換えた値
 */
export function normalize(value: unknown, ids: number[], key = ''): unknown {
  const label = (id: number) => (ids.includes(id) ? `T${ids.indexOf(id)}` : id);
  if (typeof value === 'number') {
    if (key === 'theme') return 'THEME';
    return TASK_KEYS.has(key) ? label(value) : value;
  }
  if (typeof value === 'string') return value.replace(/\d+/g, (m) => String(label(Number(m))));
  if (Array.isArray(value)) return value.map((v) => normalize(v, ids, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, ids, k)]));
  }
  return value;
}

/**
 * A high-priority task, finished unless other statuses are given.
 *
 * @param themeId - Theme / テーマID
 * @returns Task id / タスクID
 */
export function finishedTask(
  themeId: number,
  status = 'done',
  workflowStatus = 'completed',
  files = FREE,
): Promise<number> {
  const plan = seed.smallPlan(files);
  return seed.seedTask(themeId, { status, workflowStatus, priority: 'high', plan });
}

/**
 * A client that puts the given rows back to `todo` right before the first
 * candidate query, as a concurrent reopen would. Their workflowStatus stays.
 *
 * @param ids - Rows to reopen / 戻す行
 * @returns The client, and whether the reopen ran / クライアントと実行の有無
 */
export function reopenBeforeCandidateQuery(ids: number[]) {
  let reopened = false;
  const task = new Proxy(db.task, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as (args: unknown) => Promise<unknown>;
      if (prop !== 'findMany') return value;
      return async (args: { select?: Record<string, boolean> }) => {
        // The candidate query selects priority; the fingerprint also selects description.
        if (!reopened && args.select?.priority && !args.select.description) {
          reopened = true;
          await db.task.updateMany({ where: { id: { in: ids } }, data: { status: 'todo' } });
        }
        return value.call(target, args);
      };
    },
  });
  const client = new Proxy(db, {
    get(target, prop) {
      if (prop === 'task') return task;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { client, reopened: () => reopened };
}

/** A seeded theme and its task ids in creation order. */
export type Scene = { themeId: number; ids: number[] };

/**
 * Running head and companion, then every excluded kind, then the candidates.
 *
 * @param candidateFiles - One plan file list per candidate / 候補ごとの計画ファイル
 * @returns The scene / 作成した場面
 */
export async function mixedScene(candidateFiles: string[][]): Promise<Scene> {
  const base = await seed.seedSmallTheme(RUN, []);
  const { themeId } = base;
  const halted = await finishedTask(themeId, 'todo', 'plan_approved');
  await db.task.update({ where: { id: halted }, data: { haltReason: 'halted' } });
  const excluded = [
    await finishedTask(themeId, 'blocked', 'plan_approved'),
    await finishedTask(themeId, 'todo', 'verify_done'),
    await finishedTask(themeId, 'todo', 'completed'),
    await finishedTask(themeId, 'in-progress', 'completed'),
    await finishedTask(themeId),
    halted,
  ];
  const candidates: number[] = [];
  for (const files of candidateFiles) {
    candidates.push(await seed.seedTask(themeId, { plan: seed.smallPlan(files) }));
  }
  return { themeId, ids: [base.head, base.companion, ...excluded, ...candidates] };
}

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
