/**
 * workflow-handlers-files.test
 *
 * Publishing and completion on verify.md save: the PR requirement, the held
 * requirement-replan state, and gate-failure repair. Other handleSaveFile
 * responsibilities are tested under __tests__/save-file/.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const { state, errorCalls, mockFindMany, mockFindUnique, mockPrisma } =
  await import('./__tests__/save-file/save-file-core-mocks.test-helpers');
const {
  mockResolveWorkflowDir,
  mockCheckInvariants,
  mockPerformAutoCommitAndPR,
  mockAttemptVerifyRepair,
} = await import('./__tests__/save-file/save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } =
  await import('./__tests__/save-file/save-file-setup.test-helpers');
const { RequirementReplanHeldError } = await import('../../../middleware/error-handler');
const { handleSaveFile } = await import('./workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
describe('handleSaveFile — 完了は PR 作成成功を要件とすること', () => {
  const verifyAtInProgress = () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]); // no subtasks
    mockCheckInvariants.mockResolvedValueOnce([]);
  };

  test('PR要求ありで未作成・既存PRも無ければ completed にしない（verify_done 維持）', async () => {
    verifyAtInProgress();
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoCommitResult: { success: true },
      autoPRResult: { success: false, error: 'gh pr create failed' },
    });
    mockFindUnique.mockResolvedValue({ githubPrId: null }); // no linked PR via task

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).toBe('verify_done');
    expect((result as { taskCompleted?: boolean }).taskCompleted).toBe(false);
  });

  test('PR が作成成功なら staged completion で verify_done 維持（CI green 待ち）', async () => {
    verifyAtInProgress();
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoCommitResult: { success: true },
      autoPRResult: { success: true, prNumber: 9 },
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // task 948: staged completion defaults to ON — `pr` mode holds at
    // verify_done until CI goes green, instead of completing on PR creation.
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('verify_done');
  });

  test('PR が要求されていなければ（autoCreatePR=false）PR無しでも completed', async () => {
    verifyAtInProgress();
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: false, autoCreatePR: false, autoMergePR: false },
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).toBe('completed');
  });

  test('未作成でも既存リンクPRがあれば staged completion で verify_done 維持', async () => {
    verifyAtInProgress();
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoCommitResult: { success: true },
      autoPRResult: { success: false },
    });
    mockPrisma.gitHubPullRequest.findFirst.mockResolvedValueOnce({ id: 50 }); // existing PR

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // task 948: an existing linked PR satisfies the "PR required" gate, but
    // staged completion still holds at verify_done pending CI green.
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('verify_done');
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — requirement-replan の held 状態を二重ERRORログしないこと（#1041）', () => {
  test('assertReviewedTaskCurrent が RequirementReplanHeldError を投げても log.error は呼ばれず、そのまま re-throw されること', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]); // no subtasks
    mockCheckInvariants.mockResolvedValueOnce([]);
    state.assertReviewedTaskCurrentHeldReason = 'stale_task';

    await expect(
      handleSaveFile({
        params: { taskId: '1', fileType: 'verify' },
        body: 'verify content',
        set: makeSet(),
      }),
    ).rejects.toBeInstanceOf(RequirementReplanHeldError);

    expect(errorCalls.length).toBe(0);
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — 検証ゲート失敗時に自己修復ループへ差し戻すこと', () => {
  test('verificationBlocked かつ repair バウンスで implementer entry に戻すこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]); // no subtasks
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      verificationBlocked: true,
      error: '自動検証: test=NG(1)',
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({
      bounced: true,
      newStatus: 'plan_approved',
      attempt: 1,
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    // 差し戻し先 (plan_approved) を workflowStatus に反映し、completed にはしない
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('plan_approved');
  });

  test('repair が枯渇 (bounced:false) ならブロック維持で completed にしないこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      verificationBlocked: true,
      error: '自動検証: test=NG(1)',
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).not.toBe('completed');
  });
});
