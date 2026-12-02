/**
 * save-file status-guard.test
 *
 * Which file types handleSaveFile accepts at a given workflowStatus: empty
 * status, dev-mode verify, and the re-run fast-forward.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const { state, mockFindMany, mockUpdate } = await import('./save-file-core-mocks.test-helpers');
const { mockResolveWorkflowDir, mockCheckInvariants, mockPerformAutoCommitAndPR } =
  await import('./save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } = await import('./save-file-setup.test-helpers');
const { handleSaveFile } = await import('../../workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
describe('handleSaveFile — empty workflowStatus guard hardening', () => {
  test('rejects verify.md save when workflowStatus is empty string (treated as draft)', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: '', id: 1 },
      dir: '/fake/dir',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);

    await expect(
      handleSaveFile({
        params: { taskId: '1', fileType: 'verify' },
        body: 'some content',
        set: makeSet(),
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' });
  });

  test('accepts research.md save when workflowStatus is empty string (draft allows research)', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: '', id: 1 },
      dir: '/fake/dir',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: 'research content',
      set: makeSet(),
    });
    expect((result as { workflowStatus?: string }).workflowStatus).toBeDefined();
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — dev-mode single-session verify from plan_approved', () => {
  test('accepts verify.md save at plan_approved (no longer hard-rejected)', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'plan_approved', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]); // no subtasks → split-parent guard passes
    mockCheckInvariants.mockResolvedValueOnce([]);
    // Completion now requires a PR — supply a successful one.
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoCommitResult: { success: true },
      autoPRResult: { success: true, prNumber: 1, prUrl: 'https://x/pull/1' },
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // Accepted (not hard-rejected at the guard); verify passes and a PR was
    // created. task 948: staged completion defaults to ON, so a `pr`-mode
    // task no longer completes at PR creation — it holds at verify_done
    // until the PR's CI goes green.
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('verify_done');
  });

  test('still rejects verify.md save at plan_created (only plan/question allowed there)', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'plan_created', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);

    await expect(
      handleSaveFile({
        params: { taskId: '1', fileType: 'verify' },
        body: 'verify content',
        set: makeSet(),
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' });
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — 再実行の fast-forward（既存 research.md の再送不要化）', () => {
  test('draft + 既存の有効な research.md があれば verify.md 保存を受理すること（再送不要）', async () => {
    state.existingResearchContent = '# 調査結果\n依存関係とテスト戦略を確認済み。';
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]); // no subtasks
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockPerformAutoCommitAndPR.mockResolvedValueOnce({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoCommitResult: { success: true },
      autoPRResult: { success: true, prNumber: 2, prUrl: 'https://x/pull/2' },
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // Rejected before the fix (draft only accepts research/question); now the
    // existing research.md fast-forwards draft → research_done and the save
    // runs. task 948: staged completion defaults to ON, so it holds at
    // verify_done (CI-green pending) rather than completing at PR creation.
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('verify_done');
    // The fast-forward persisted research_done before the verify transition.
    const statuses = mockUpdate.mock.calls.map(
      (c) => (c[0] as { data?: { workflowStatus?: string } })?.data?.workflowStatus,
    );
    expect(statuses).toContain('research_done');
  });

  test('draft + 既存 research.md が無ければ従来どおり verify.md 保存を拒否すること', async () => {
    state.existingResearchContent = null;
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);

    await expect(
      handleSaveFile({
        params: { taskId: '1', fileType: 'verify' },
        body: 'verify content',
        set: makeSet(),
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' });
  });

  test('draft + 既存 research.md があれば plan.md 保存も受理し plan_created へ進むこと', async () => {
    state.existingResearchContent = '# 調査結果\n依存関係とテスト戦略を確認済み。';
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'plan' },
      body: '# 実装計画\n- [ ] 手順1',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).toBe('plan_created');
  });

  test('既存 research.md が薄すぎる（再利用不可）なら fast-forward せず拒否すること', async () => {
    state.existingResearchContent = '短い'; // isReusableArtifact mock: <10 chars → not reusable
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);

    await expect(
      handleSaveFile({
        params: { taskId: '1', fileType: 'verify' },
        body: 'verify content',
        set: makeSet(),
      }),
    ).rejects.toMatchObject({ name: 'ValidationError' });
  });
});
