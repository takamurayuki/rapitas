/**
 * save-file content-gates.test
 *
 * Content-dependent outcomes of handleSaveFile: "no change" research, the phase
 * critic gate, and rejection of log-polluted markdown.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const { mockUpdate } = await import('./save-file-core-mocks.test-helpers');
const { mockResolveWorkflowDir, mockCheckInvariants, mockApplyPhaseCriticGate } =
  await import('./save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } = await import('./save-file-setup.test-helpers');
const { handleSaveFile } = await import('../../workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
describe('handleSaveFile — 修正不要の調査でも完了ゲートを省略しない', () => {
  test('「結論: 修正不要」でも運用確認が残る場合は research_done に留まる', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: '# 調査結果\n\n## 結論: 修正不要\n既存実装で充足。バックエンド再起動と運用経路の確認は未実施。',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).toBe('research_done');
  });

  test('修正不要結論が無い通常 research.md は research_done に進むこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: '# 調査結果\n## 影響範囲\n変更が必要',
      set: makeSet(),
    });

    expect((result as { workflowStatus?: string }).workflowStatus).toBe('research_done');
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — 批評ゲートに不合格となった場合、その旨をレスポンスで明示すること', () => {
  test('research.md が批評ゲートで rollback された場合、criticGateRejected/message/criticReasons を含むこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockApplyPhaseCriticGate.mockResolvedValueOnce({
      bounced: true,
      newStatus: 'draft',
      reasons: ['[completeness] テスト対象ファイルの言及がない', '[completeness] 依存関係が不明確'],
      severity: 75,
    });

    const result = (await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: '# 調査結果\n## 影響範囲\n変更が必要',
      set: makeSet(),
    })) as {
      success?: boolean;
      workflowStatus?: string;
      criticGateRejected?: boolean;
      criticReasons?: string[];
      criticSeverity?: number;
      message?: string;
    };

    // workflowStatus reflects the rollback (not research_done) — this alone was
    // already correct before the fix; the bug was that nothing ELSE in the
    // response told the saving agent WHY, so it kept reporting plain success.
    expect(result.workflowStatus).toBe('draft');
    expect(result.criticGateRejected).toBe(true);
    expect(result.criticReasons).toEqual([
      '[completeness] テスト対象ファイルの言及がない',
      '[completeness] 依存関係が不明確',
    ]);
    expect(result.criticSeverity).toBe(75);
    expect(result.message).toContain('批評ゲート');
    expect(result.message).toContain('バグではなく');
  });

  test('批評ゲートを通過した場合は criticGateRejected を含まないこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockApplyPhaseCriticGate.mockResolvedValueOnce({ bounced: false });

    const result = (await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: '# 調査結果\n## 影響範囲\n変更が必要',
      set: makeSet(),
    })) as { workflowStatus?: string; criticGateRejected?: boolean };

    expect(result.workflowStatus).toBe('research_done');
    expect(result.criticGateRejected).toBeUndefined();
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — ログ混入で壊れた md は保存を拒否すること', () => {
  test('plan.md にログが混入していたら 422 で拒否し、保存・遷移しない', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'research_done', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    const set = makeSet();
    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'plan' },
      body: '# 実装計画\n[System: thinking_tokens]\n[System: init]\n[Tool: Read] -> a.ts\nゴミ出力',
      set,
    });

    expect(set.status).toBe(422);
    expect((result as { error?: string }).error).toContain('実行ログ');
    // 壊れたmdは保存せず、status も進めない
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test('正常な plan.md は通常どおり保存・遷移する', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'research_done', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);
    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'plan' },
      body: '# 実装計画\n## 設計判断の根拠\n理由\n## 実装チェックリスト\n- [ ] x',
      set: makeSet(),
    });
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('plan_created');
  });
});
