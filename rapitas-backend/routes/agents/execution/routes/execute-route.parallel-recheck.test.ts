/**
 * execute-route.parallel-recheck テスト
 *
 * タスク1594: 手での実行も、確かめ直しのしるしが未消化なら実装の前に重なりを
 * 確かめる。重なれば setup と起動の前に断り、相手と重なったファイルを返す。
 * しるしのない実行と、調査や計画だけの実行はこれまでどおり始まる。
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  executeSetup,
  executeTask,
  isTaskExecutionLocked,
  mark,
  plan,
  post,
  releaseAll,
  resetWorld,
  rowsOf,
  world,
} from './execute-route.parallel-recheck.test-support';

const SHARED = 'rapitas-backend/services/alpha/a.ts';
const OTHER = 'rapitas-frontend/src/beta/b.tsx';
const RESEARCH = `# 調査結果

## 影響範囲
対象は \`${SHARED}\` です。依存元は 1 件で、公開の型は変わりません。

## 依存関係
呼び出し元は route だけです。

## 実装方針
関数を 1 つ追加し、既存の呼び出し元から使います。

## テスト戦略
route を通すテストを追加します。
`;

beforeEach(() => {
  releaseAll(1470, 1471);
  resetWorld();
  world.tasks[1470] = { plan: plan(SHARED) };
  world.tasks[10] = { plan: plan(SHARED) };
});

const refused = async (taskId = 1470, body: Record<string, unknown> = {}) => {
  const res = await post(taskId, body);
  // Without the gate this fails here first: the agent was launched.
  expect(executeTask).not.toHaveBeenCalled();
  expect(executeSetup).not.toHaveBeenCalled();
  expect(res.status).toBe(409);
  expect(res.json.code).toBe('PARALLEL_RECHECK_HOLD');
  expect(isTaskExecutionLocked(taskId)).toBe(false);
  return res.json;
};

const started = async (body: Record<string, unknown> = {}) => {
  const res = await post(1470, body);
  expect(res.status).toBe(200);
  expect(res.json.success).toBe(true);
  expect(executeTask).toHaveBeenCalledTimes(1);
};

describe('重なる手での実行は断る', () => {
  test('停止中の枠の相手とファイルが重なれば 409 で相手とファイルを返し、しるしは残る', async () => {
    mark(1470);
    world.slot = [10];
    const json = await refused();
    expect(json.opponentTaskId).toBe(10);
    expect(json.reason).toBe('file_overlap');
    expect(json.files).toEqual([SHARED]);
    expect(json.error).toContain('#10');
    expect(json.error).toContain(SHARED);
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
    expect(rowsOf(1470, 'parallel_recheck_held')).toHaveLength(1);
  });

  test('ファイルを特定できない理由では詳細を返す', async () => {
    mark(1470);
    world.slot = [10];
    world.tasks[1470] = { plan: plan('rapitas-backend/services/alpha/b.ts') };
    const json = await refused();
    expect(json.opponentTaskId).toBe(10);
    expect(json.files).toEqual([]);
    expect(json.detail).not.toBe('');
    expect(json.error).toContain(json.detail as string);
  });

  test('枠にいない、手で実行中の相手と重なれば断る（パスの表記違いも同じリポジトリ）', async () => {
    mark(1470);
    world.running = [{ taskId: 10, dir: '\\REPO\\' }];
    expect((await refused()).opponentTaskId).toBe(10);
  });

  test('themeId が無いしるし付きタスクも、手で実行中の相手と比較する', async () => {
    mark(1470);
    world.tasks[1470].themeId = null;
    world.running = [{ taskId: 10, dir: '/repo' }];
    expect((await refused()).opponentTaskId).toBe(10);
  });

  test('重なる 2 件を同時に実行しても起動は 1 件だけ（実行の行ができる前でも）', async () => {
    mark(1470, 1_000);
    mark(1471, 2_000);
    world.tasks[1471] = { plan: plan(SHARED) };
    const results = await Promise.all([post(1470), post(1471)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(executeTask).toHaveBeenCalledTimes(1);
  });

  test('lightweight の draft に再利用できる research があれば実装に入るので断る', async () => {
    mark(1470);
    world.slot = [10];
    world.tasks[1470] = {
      workflowStatus: 'draft',
      workflowMode: 'lightweight',
      research: RESEARCH,
    };
    expect((await refused()).opponentTaskId).toBe(10);
  });

  test('調査の draft でも instruction があれば実装に入り得るので確かめる', async () => {
    mark(1470);
    world.slot = [10];
    world.tasks[1470] = { workflowStatus: 'draft' };
    const json = await refused(1470, { instruction: '直して' });
    expect(json.reason).toBe('candidate_files_missing');
  });
});

describe('読み取りの失敗と境目', () => {
  test.each([
    ['slotReadFails', 'active_set_unreadable'],
    ['runningReadFails', 'running_tasks_unreadable'],
    ['markReadFails', 'mark_read_failed'],
  ] as const)('%s なら %s で断る', async (flag, reason) => {
    mark(1470);
    world[flag] = true;
    const json = await refused();
    expect(json.reason).toBe(reason);
    expect(json.opponentTaskId).toBeNull();
  });

  test('相手がいて自分の計画ファイルが無ければ断る', async () => {
    mark(1470);
    world.slot = [10];
    world.tasks[1470] = {};
    expect((await refused()).reason).toBe('candidate_files_missing');
  });

  test('相手が 0 件で計画ファイルが無ければ起動し、しるしは消化しない', async () => {
    mark(1470);
    world.tasks[1470] = {};
    await started();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
  });
});

describe('始まる実行', () => {
  test('しるしがあり重ならなければ、枠に在籍していなくても起動して passed を書く', async () => {
    mark(1470);
    world.slot = [10];
    world.tasks[10] = { plan: plan(OTHER) };
    await started();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('相手が 0 件なら起動する', async () => {
    mark(1470);
    await started();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('別のリポジトリで実行中のタスクは相手にしない', async () => {
    mark(1470);
    world.running = [{ taskId: 10, dir: '/elsewhere' }];
    await started();
  });

  test('しるしが無ければ重なっていても起動し、parallel_recheck の行は増えない', async () => {
    world.slot = [10];
    await started();
    expect(world.transitions.filter((r) => r.cause.startsWith('parallel_recheck'))).toEqual([]);
  });

  test.each([
    ['mode: research', {}, { mode: 'research' }],
    ['調査の draft', { workflowStatus: 'draft', plan: undefined }, {}],
    ['計画の research_done', { workflowStatus: 'research_done', plan: undefined }, {}],
  ])('しるしがあっても %s は起動し、しるしは残る', async (_name, over, body) => {
    mark(1470);
    world.slot = [10];
    world.tasks[1470] = { ...world.tasks[1470], ...over };
    await started(body);
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
    expect(rowsOf(1470, 'parallel_recheck_held')).toHaveLength(0);
  });

  test('しるしが読めなくても、調査だけの実行は起動する', async () => {
    mark(1470);
    world.markReadFails = true;
    await started({ mode: 'research' });
  });

  test('準備中に停止されたら起動せず、しるしは消化されない', async () => {
    mark(1470);
    executeSetup.mockImplementationOnce(async () => {
      releaseAll(1470);
      return { developerModeConfig: { id: 1 }, session: { id: 77 }, worktreePath: '/repo/w' };
    });
    expect((await post(1470)).status).toBe(409);
    expect(executeTask).not.toHaveBeenCalled();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
  });

  test('消化の書き込み中に停止が来ても、消化だけして起動しないことはない', async () => {
    mark(1470);
    world.onPassedWrite = () => releaseAll(1470);
    await started();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('executeSetup が失敗したら、しるしは消化されない', async () => {
    mark(1470);
    world.setupFails = true;
    await post(1470);
    expect(executeSetup).toHaveBeenCalledTimes(1);
    expect(executeTask).not.toHaveBeenCalled();
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
    expect(isTaskExecutionLocked(1470)).toBe(false);
  });
});
