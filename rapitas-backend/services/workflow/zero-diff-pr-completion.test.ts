import { expect, mock, test } from 'bun:test';
import type { CompletionReviewReceipt } from './requirement-replan-commit';
import type { ZeroDiffDependencies } from './zero-diff-pr-completion';

mock.module('../../config', () => ({ prisma: {} }));
mock.module('../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: async () => {},
}));
const { inspectZeroDiffTarget, settleZeroDiffConflict } = await import('./zero-diff-pr-completion');

const worktreeHead = 'a'.repeat(40);
const prHead = 'b'.repeat(40);
const worktree = '/task';
const title = 'PR #42 の競合を解消';
const repository = 'github.com/example/rapitas';
const openPr = {
  number: 42,
  state: 'OPEN',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  mergedAt: null as string | null,
  headRefOid: prHead,
};
const receipt: CompletionReviewReceipt = {
  taskId: 19,
  executionId: 7,
  evaluatedUpdatedAt: new Date('2026-12-01T00:00:00Z'),
  review: {
    snapshotDigest: 'reviewed-digest',
    verdict: { kind: 'no_mismatch', reason: '適合' },
    durationMs: 1,
    tokensUsed: 0,
    modelName: 'verifier',
  },
};
const task = {
  title,
  parentId: null as number | null,
  theme: { repositoryUrl: 'https://github.com/example/rapitas.git' },
  githubPrId: 99 as number | null,
  description: 'PR #42 の競合を解消する。機能追加は本タスクの対象外。',
  autoMergePR: true,
};
const emptyDiff = { files: [], commits: [], branch: 'task', head: worktreeHead };

function fixture() {
  const writes: string[] = [];
  const gh = mock(async (_args: string[], _path: string) => JSON.stringify(openPr));
  const assertCurrent = mock(async (_receipt: CompletionReviewReceipt) => {});
  const readTask = mock(async () => task);
  const findWorktree = mock(async () => worktree as string | null);
  const readDiff = mock(async (): ReturnType<ZeroDiffDependencies['readDiff']> => emptyDiff);
  const hasResidualChanges = mock(async () => false);
  const writeEvidence = mock(
    async (
      _receipt: CompletionReviewReceipt,
      _status: string,
      _metadata: Record<string, unknown>,
    ) => {
      writes.push('根拠');
    },
  );
  const complete = mock(async (_receipt: CompletionReviewReceipt) => {
    writes.push('完了');
    return { committed: true, reason: 'conflict_resolution_completed' };
  });
  const block = mock(
    async (_receipt: CompletionReviewReceipt, _reason: string, _status: string) => {
      writes.push('ブロック');
    },
  );
  const deps = {
    readTask,
    findWorktree,
    canonicalPath: async (path: string) => path,
    isWorktreeRoot: async () => true,
    readBase: async () => 'develop',
    readDiff,
    hasResidualChanges,
    readRemote: async () => null,
    gh,
    assertCurrent,
    writeEvidence,
    complete,
    block,
    sleep: mock(async (_ms: number) => {}),
  } satisfies ZeroDiffDependencies;

  async function run() {
    return settleZeroDiffConflict(
      {
        receipt,
        workflowStatus: 'in_progress',
        target: await inspectZeroDiffTarget(receipt.taskId, undefined, deps),
      },
      deps,
    );
  }
  return { deps, writes, run };
}

test.each([
  ['マージ可能', 'completed', openPr, title],
  [
    'マージ済み',
    'completed',
    {
      ...openPr,
      state: 'MERGED',
      mergedAt: '2026-12-02T00:00:00Z',
      mergeable: 'UNKNOWN',
      mergeStateStatus: 'UNKNOWN',
    },
    title,
  ],
  ['競合中', 'blocked', { ...openPr, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, title],
  ['判定不明', 'blocked', { ...openPr, mergeStateStatus: 'UNKNOWN' }, title],
  ['取得失敗', 'blocked', null, title],
  ['題名が定型外', 'not_applicable', openPr, '資料を更新'],
] as const)('%s の場合は %s', async (_label, status, response, taskTitle) => {
  const { deps, writes, run } = fixture();
  deps.readTask.mockResolvedValue({ ...task, title: taskTitle });
  if (response) deps.gh.mockResolvedValue(JSON.stringify(response));
  else deps.gh.mockRejectedValueOnce(new Error('取得失敗'));
  expect(await run()).toBe(status);

  if (status === 'completed') {
    expect(writes).toEqual(['根拠', '完了']);
    expect(deps.writeEvidence).toHaveBeenCalledWith(receipt, 'in_progress', {
      repository,
      confirmedAt: expect.any(String),
      state: response?.state,
      mergedAt: response?.mergedAt,
      mergeable: response?.mergeable,
      mergeStateStatus: response?.mergeStateStatus,
      headRefOid: prHead,
      prNumber: 42,
      worktreeHead,
      filesChanged: 0,
      executionId: receipt.executionId,
      snapshotDigest: 'reviewed-digest',
    });
    expect(deps.gh).toHaveBeenCalledWith(
      [
        'pr',
        'view',
        '42',
        '--repo',
        repository,
        '--json',
        'number,state,mergedAt,mergeable,mergeStateStatus,headRefOid',
      ],
      worktree,
    );
  } else {
    expect(deps.complete).not.toHaveBeenCalled();
    expect(deps.writeEvidence).not.toHaveBeenCalled();
    expect(writes).toEqual(status === 'blocked' ? ['ブロック'] : []);
    if (status === 'not_applicable') expect(deps.gh).not.toHaveBeenCalled();
  }
});

test.each([
  ['番号違い', { number: 99 }],
  ['閉鎖済み未マージ', { state: 'CLOSED' }],
  ['競合状態', { mergeStateStatus: 'DIRTY' }],
  ['可否不明', { mergeable: 'UNKNOWN' }],
  ['マージ時刻なし', { state: 'MERGED' }],
  ['マージ時刻が不正', { state: 'MERGED', mergedAt: '1' }],
  ['不正なヘッド', { headRefOid: 'x' }],
] as const)('%s の応答では完了できない', async (_label, response) => {
  const { deps, writes, run } = fixture();
  deps.gh.mockResolvedValue(JSON.stringify({ ...openPr, ...response }));
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
});

test.each(['CLEAN', 'HAS_HOOKS', 'BLOCKED', 'BEHIND', 'UNSTABLE'])(
  '定型題名に一致すれば DB の PR リンクなしでも %s を確認できる',
  async (mergeStateStatus) => {
    const { deps, writes, run } = fixture();
    deps.readTask.mockResolvedValue({ ...task, title: title + '（再試行）', githubPrId: null });
    deps.gh.mockResolvedValue(JSON.stringify({ ...openPr, mergeStateStatus }));
    expect(await run()).toBe('completed');
    expect(writes).toEqual(['根拠', '完了']);
  },
);

test.each(['PR #0 の競合を解消', 'PR #0042 の競合を解消', 'PR #9007199254740992 の競合を解消'])(
  '有効な番号と定型題名の両方が必要 (%s)',
  async (invalidTitle) => {
    const { deps, run } = fixture();
    deps.readTask.mockResolvedValue({ ...task, title: invalidTitle });
    expect(await run()).toBe('not_applicable');
    expect(deps.gh).not.toHaveBeenCalled();
  },
);

test('ステージ領域に残差があれば従来の経路へ渡す', async () => {
  const { deps, run } = fixture();
  deps.hasResidualChanges.mockResolvedValueOnce(true);
  expect(await run()).toBe('not_applicable');
  expect(deps.gh).not.toHaveBeenCalled();
});

test('サブタスクは従来の経路へ渡す', async () => {
  const { deps, run } = fixture();
  deps.readTask.mockResolvedValue({ ...task, parentId: 3 });
  expect(await run()).toBe('not_applicable');
  expect(deps.gh).not.toHaveBeenCalled();
});

test('作業コピーがなければブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.findWorktree.mockResolvedValue(null);
  expect(await run()).toBe('blocked');
  expect(deps.gh).not.toHaveBeenCalled();
  expect(writes).toEqual(['ブロック']);
});

test('分岐元が取得できなければブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.readDiff.mockRejectedValueOnce(new Error('base_not_found'));
  expect(await run()).toBe('blocked');
  expect(deps.gh).not.toHaveBeenCalled();
  expect(writes).toEqual(['ブロック']);
});

test('GitHub 応答直後の HEAD の変化でブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockImplementationOnce(async () => {
    deps.readDiff.mockResolvedValueOnce({ ...emptyDiff, head: prHead });
    return JSON.stringify(openPr);
  });
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
});

test('例外適用時の差分が変われば通常ゲートへ渡さない', async () => {
  const { deps, writes } = fixture();
  expect(
    await settleZeroDiffConflict(
      {
        receipt,
        target: { kind: 'not_applicable' },
        workflowStatus: 'in_progress',
        claim: {
          runId: 'run',
          sha: worktreeHead,
          prNumber: 42,
          path: worktree,
          title,
          branch: 'task',
          repository,
        },
      },
      deps,
    ),
  ).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
});

test('根拠の保存失敗では完了を呼ばない', async () => {
  const { deps, writes, run } = fixture();
  deps.writeEvidence.mockRejectedValueOnce(new Error('監査保存失敗'));
  await expect(run()).rejects.toThrow('監査保存失敗');
  expect(writes).toEqual([]);
  expect(deps.complete).not.toHaveBeenCalled();
});

test('確認の間に別の実行へ交代したらブロックも完了も行わない', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockRejectedValueOnce(new Error('取得失敗'));
  deps.assertCurrent.mockRejectedValueOnce(new Error('execution_superseded'));
  await expect(run()).rejects.toThrow('execution_superseded');
  expect(writes).toEqual([]);
});

test('未完了サブタスクがあれば書き込み前に止まる', async () => {
  const { deps, writes, run } = fixture();
  deps.assertCurrent.mockRejectedValueOnce(new Error('open_subtasks'));
  await expect(run()).rejects.toThrow('open_subtasks');
  expect(writes).toEqual([]);
});

const unknownPr = JSON.stringify({ ...openPr, mergeable: 'UNKNOWN' });
const blockReason = (deps: ReturnType<typeof fixture>['deps']) => deps.block.mock.calls[0]?.[1];

test('UNKNOWN の後に MERGEABLE なら完了する', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockResolvedValueOnce(JSON.stringify({ ...openPr, mergeStateStatus: 'UNKNOWN' }));
  expect(await run()).toBe('completed');
  expect(writes).toEqual(['根拠', '完了']);
  expect(deps.gh).toHaveBeenCalledTimes(2);
  expect(deps.sleep.mock.calls).toEqual([[5_000]]);
});

test('null の応答は読み直さない', async () => {
  const { deps, run } = fixture();
  deps.gh.mockResolvedValue('null');
  expect(await run()).toBe('blocked');
  expect(deps.gh).toHaveBeenCalledTimes(1);
  expect(deps.sleep).not.toHaveBeenCalled();
});

test('確定した応答は待たない', async () => {
  const { deps, run } = fixture();
  expect(await run()).toBe('completed');
  expect(deps.sleep).not.toHaveBeenCalled();
});

test('最後の読み直しで確定すれば完了する', async () => {
  const { deps, run } = fixture();
  deps.gh.mockResolvedValueOnce(unknownPr).mockResolvedValueOnce(unknownPr);
  expect(await run()).toBe('completed');
  expect(deps.gh).toHaveBeenCalledTimes(3);
  expect(deps.sleep).toHaveBeenCalledTimes(2);
});

test('UNKNOWN が続けばブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockResolvedValue(unknownPr);
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
  expect(deps.gh).toHaveBeenCalledTimes(3);
  expect(deps.sleep).toHaveBeenCalledTimes(2);
});

test.each([
  { mergeable: 'CONFLICTING', mergeStateStatus: 'UNKNOWN' },
  { mergeable: 'UNKNOWN', mergeStateStatus: 'DIRTY' },
  { state: 'CLOSED', mergeable: 'UNKNOWN' },
])('競合が確定した応答は読み直さない %o', async (response) => {
  const { deps, run } = fixture();
  deps.gh.mockResolvedValue(JSON.stringify({ ...openPr, ...response }));
  expect(await run()).toBe('blocked');
  expect(deps.gh).toHaveBeenCalledTimes(1);
  expect(deps.sleep).not.toHaveBeenCalled();
});

test('読み直し中の HEAD の変化でブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockResolvedValueOnce(unknownPr);
  deps.sleep.mockImplementationOnce(async () => {
    deps.readDiff.mockResolvedValueOnce({ ...emptyDiff, head: prHead });
  });
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
  expect(blockReason(deps)).toBe('zero_diff_pr_unconfirmed: worktree_recheck');
});

test('読み直しで競合が分かればブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.gh
    .mockResolvedValueOnce(unknownPr)
    .mockResolvedValue(JSON.stringify({ ...openPr, mergeable: 'CONFLICTING' }));
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
  expect(deps.gh).toHaveBeenCalledTimes(2);
});

test('読み直し中の取得失敗はブロックする', async () => {
  const { deps, writes, run } = fixture();
  deps.gh.mockResolvedValueOnce(unknownPr).mockRejectedValueOnce(new Error('取得失敗'));
  expect(await run()).toBe('blocked');
  expect(writes).toEqual(['ブロック']);
  expect(blockReason(deps)).toBe('zero_diff_pr_unconfirmed: github: 取得失敗');
});
