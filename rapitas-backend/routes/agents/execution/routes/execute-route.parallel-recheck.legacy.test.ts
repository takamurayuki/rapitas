/**
 * タスク1594: DB未移行の旧成果物も受付時の予測に含める。
 * 一時ディレクトリの実ファイルを使い、予測・役割解決・routeを通す。
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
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
import { getTaskWorkflowDir } from '../../../../services/workflow/workflow-paths';

const { prisma } = await import('../../../../config/database');
const { predictStatusFromExistingArtifacts } =
  await import('../../../../services/workflow/artifact-reuse-reconciler');

const SHARED = 'rapitas-backend/services/alpha/a.ts';
const RESEARCH = `# 調査結果
## 影響範囲
対象は \`${SHARED}\` です。依存元は1件で公開の型は変わりません。
## 依存関係
呼び出し元はrouteだけです。
## 実装方針
関数を1つ追加し、既存の呼び出し元から使います。
## テスト戦略
routeを通す正常系と読み取り障害のテストを追加します。
`;
const PLAN = `# 実装計画
## 設計判断の根拠
既存の実装へ最小限の変更を加える。
## 変更予定ファイル
${plan(SHARED)}
## 実装チェックリスト
- [ ] 対象を修正する
## リスク
重複実行を防ぐ。
## 完了条件
対象テストが通る。
`;
let fixtureDir: string;
let previousDataDir: string | undefined;
let readSpy: ReturnType<typeof spyOn>;
let updateSpy: ReturnType<typeof spyOn>;

beforeEach(async () => {
  previousDataDir = process.env.RAPITAS_DATA_DIR;
  fixtureDir = await mkdtemp(join(tmpdir(), 'rapitas-1594-legacy-'));
  process.env.RAPITAS_DATA_DIR = fixtureDir;
  releaseAll(1470);
  resetWorld();
  world.realRoles = true;
  world.tasks[1470] = { workflowStatus: 'draft', workflowMode: 'lightweight' };
  world.tasks[10] = { plan: plan(SHARED) };
  world.slot = [10];
  mark(1470);
  await mkdir(getTaskWorkflowDir(null, 1, 1470), { recursive: true });
  readSpy = spyOn(prisma.workflowFile, 'findUnique');
  updateSpy = spyOn(prisma.task, 'update');
});

afterEach(async () => {
  readSpy.mockRestore();
  updateSpy.mockRestore();
  releaseAll(1470);
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  // mkdtempが作った、このテスト専用の絶対パスだけを撤去する。
  await rm(fixtureDir, { recursive: true, force: true });
});

test.each(['行なし', 'contentがnull'] as const)(
  '旧researchが重なれば%sでもsetupと起動を断る',
  async (state) => {
    await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'), RESEARCH);
    if (state === 'contentがnull') readSpy.mockResolvedValueOnce({ content: null });
    const result = await post(1470, { agentConfigId: 7 });
    // 修正前は旧researchを見落とし、実ロール解決で実装役として起動する。
    expect(executeTask).not.toHaveBeenCalled();
    expect(executeSetup).not.toHaveBeenCalled();
    expect(result.status).toBe(409);
    expect(result.json.reason).toBe('file_overlap');
    expect(result.json.opponentTaskId).toBe(10);
    expect(result.json.files).toEqual([SHARED]);
    expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
    expect(isTaskExecutionLocked(1470)).toBe(false);
  },
);

test.each(['行なし', 'contentがnull'] as const)(
  '厳密予測は%sの旧researchを読み、DBを書き換えない',
  async (state) => {
    await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'), RESEARCH);
    if (state === 'contentがnull') readSpy.mockResolvedValueOnce({ content: null });
    expect(await predictStatusFromExistingArtifacts(1470, 'draft', false, true)).toBe(
      'research_done',
    );
    expect(updateSpy).not.toHaveBeenCalled();
    expect(rowsOf(1470, 'artifact_reuse_fastforward')).toHaveLength(0);
    expect(
      await prisma.workflowFile.findUnique({
        where: { taskId_fileType: { taskId: 1470, fileType: 'research' } },
      }),
    ).toBeNull();
  },
);

test('旧researchで重ならなければ実ロール解決で実装を始める', async () => {
  await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'), RESEARCH);
  world.tasks[10] = { plan: plan('rapitas-frontend/src/beta/b.tsx') };
  const result = await post(1470, { agentConfigId: 7 });
  expect(result.status).toBe(200);
  expect(executeTask).toHaveBeenCalledTimes(1);
  expect(executeTask.mock.calls[0][0]).toMatchObject({ investigationMode: undefined });
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(1);
});

test('DBの空文字は旧researchで置き換えない', async () => {
  await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'), RESEARCH);
  readSpy.mockResolvedValueOnce({ content: '' });
  expect(await predictStatusFromExistingArtifacts(1470, 'draft', false, true)).toBe('draft');
  expect(updateSpy).not.toHaveBeenCalled();
});

test.each(['行なし', 'contentがnull'] as const)(
  '旧planも%sのときは予測に含め、計画だけの実行と誤判定しない',
  async (state) => {
    world.tasks[1470] = { workflowStatus: 'research_done', workflowMode: 'standard' };
    await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'plan.md'), PLAN);
    if (state === 'contentがnull') readSpy.mockResolvedValueOnce({ content: null });
    const result = await post(1470, { agentConfigId: 7 });
    expect(result.status).toBe(409);
    expect(result.json.reason).toBe('file_overlap');
    expect(result.json.files).toEqual([SHARED]);
    expect(executeTask).not.toHaveBeenCalled();
    expect(executeSetup).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  },
);

test('nullのDB行が読み直しても残る場合も、旧researchを見落として起動しない', async () => {
  await writeFile(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'), RESEARCH);
  readSpy.mockResolvedValue({ content: null });
  const result = await post(1470, { agentConfigId: 7 });
  // 通常の読取は行が存在すればnullを返す。門は比較不能として保留する。
  expect(result.status).toBe(409);
  expect(result.json.reason).toBe('candidate_files_missing');
  expect(result.json.detail).toBeTruthy();
  expect(executeTask).not.toHaveBeenCalled();
  expect(executeSetup).not.toHaveBeenCalled();
});

test('旧ファイルも存在しない場合は調査専用で起動する', async () => {
  expect((await post(1470, { agentConfigId: 7 })).status).toBe(200);
  expect(executeTask.mock.calls[0][0]).toMatchObject({ investigationMode: true });
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
});

test('旧ファイルの読み取り障害を不存在に変換せず、門で断る', async () => {
  // ファイルの位置にディレクトリを作り、OSに依存する権限設定なしで読み取りを失敗させる。
  await mkdir(join(getTaskWorkflowDir(null, 1, 1470), 'research.md'));
  await expect(predictStatusFromExistingArtifacts(1470, 'draft', false, true)).rejects.toThrow();
  const result = await post(1470, { agentConfigId: 7 });
  expect(result.status).toBe(409);
  expect(result.json.reason).toBe('candidate_files_missing');
  expect(executeSetup).not.toHaveBeenCalled();
  expect(executeTask).not.toHaveBeenCalled();
  expect(rowsOf(1470, 'parallel_recheck_passed')).toHaveLength(0);
});
