/**
 * タスク1594の差し戻しF1: 予測時の読取失敗を成果物なしと誤認しない。
 * 実際のroute、予測、ロール解決、指示組立てを通し、DBとCLIを置き換える。
 */
import { beforeEach, expect, test } from 'bun:test';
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
const RESEARCH = `# 調査結果
## 影響範囲
対象は \`${SHARED}\` です。依存元は1件で公開の型は変わりません。
## 依存関係
呼び出し元はrouteだけです。
## 実装方針
関数を1つ追加し、既存の呼び出し元から使います。
## テスト戦略
routeを通す正常系と読取障害のテストを追加します。
`;

beforeEach(() => {
  releaseAll(1470);
  resetWorld();
  world.realRoles = true;
  world.tasks[1470] = {
    workflowStatus: 'draft',
    workflowMode: 'lightweight',
    research: RESEARCH,
  };
  world.tasks[10] = { plan: plan(SHARED) };
  world.slot = [10];
  mark(1470);
});

test.each([0, 1, 10])('research読取失敗が%d回でも重複実装をsetup前に断る', async (failures) => {
  world.researchReadFailures = failures;
  const result = await post(1470, { agentConfigId: 7 });
  // 修正前は初回障害を不存在と誤認し、再読取で実装役へ進んで起動する。
  expect(executeTask).not.toHaveBeenCalled();
  expect(executeSetup).not.toHaveBeenCalled();
  expect(result.status).toBe(409);
  expect(result.json.code).toBe('PARALLEL_RECHECK_HOLD');
  expect(result.json.reason).toBe(failures < 2 ? 'file_overlap' : 'candidate_files_missing');
  if (failures < 2) {
    expect(result.json.opponentTaskId).toBe(10);
    expect(result.json.files).toEqual([SHARED]);
  }
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
  expect(isTaskExecutionLocked(1470)).toBe(false);
});

test('一時障害後も重ならなければ実ロール解決で実装役として起動する', async () => {
  world.researchReadFailures = 1;
  world.tasks[10] = { plan: plan('rapitas-frontend/src/beta/b.tsx') };
  const result = await post(1470, { agentConfigId: 7 });
  expect(result.status).toBe(200);
  expect(executeSetup).toHaveBeenCalledTimes(1);
  expect(executeTask).toHaveBeenCalledTimes(1);
  expect(executeTask.mock.calls[0][0]).toMatchObject({ investigationMode: undefined });
  expect(rowsOf(1470, 'artifact_reuse_fastforward')).toHaveLength(1);
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(1);
  expect(world.researchReads).toBeGreaterThan(1);
});

test('成果物が存在しないと確認できる調査実行は実ロール解決でも起動する', async () => {
  world.tasks[1470].research = undefined;
  const result = await post(1470, { agentConfigId: 7 });
  expect(result.status).toBe(200);
  expect(executeTask).toHaveBeenCalledTimes(1);
  expect(executeTask.mock.calls[0][0]).toMatchObject({ investigationMode: true });
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
});

test('明示された調査モードは読取障害があっても読み取り専用で起動する', async () => {
  world.researchReadFailures = 1;
  const result = await post(1470, { mode: 'research', agentConfigId: 7 });
  expect(result.status).toBe(200);
  expect(executeTask).toHaveBeenCalledTimes(1);
  expect(executeTask.mock.calls[0][0]).toMatchObject({ investigationMode: true });
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
});
