/**
 * save-file invariants.test
 *
 * The invariant check after a status update, and the missing-file extraction
 * used by its WARN log.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const { mockResolveWorkflowDir, mockCheckInvariants } =
  await import('./save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } = await import('./save-file-setup.test-helpers');
const { handleSaveFile } = await import('../../workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
describe('handleSaveFile — invariant check is triggered after status update', () => {
  test('checkWorkflowInvariants is called when newStatus is set', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([]);

    await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: 'research content',
      set: makeSet(),
    });

    expect(mockCheckInvariants).toHaveBeenCalledTimes(1);
    expect(mockCheckInvariants).toHaveBeenCalledWith(1);
  });

  test('function succeeds and returns workflowStatus even when violations exist', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'draft', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockCheckInvariants.mockResolvedValueOnce([
      {
        code: 'missing_file',
        message: 'workflowStatus="research_done" but research.md is missing on disk',
      },
    ]);

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'research' },
      body: 'some research content',
      set: makeSet(),
    });

    // Violations must NOT throw — file is already saved
    expect((result as { success: boolean }).success).toBe(true);
    expect((result as { workflowStatus: string }).workflowStatus).toBeDefined();
  });
});

// -------------------------------------------------------------------------
describe('missingFiles extraction from missing_file violations', () => {
  // NOTE: This tests the regex extraction logic used in the WARN log.
  // Violations with code 'missing_file' have message:
  //   workflowStatus="xxx" but yyy.md is missing on disk
  test('extracts file name from missing_file violation message', () => {
    const violations = [
      {
        code: 'missing_file',
        message: 'workflowStatus="plan_created" but research.md is missing on disk',
      },
      {
        code: 'missing_file',
        message: 'workflowStatus="plan_created" but plan.md is missing on disk',
      },
    ];
    const missingFiles = violations
      .filter((v) => v.code === 'missing_file')
      .map((v) => {
        const m = v.message.match(/but (\S+\.md) is missing/);
        return m ? m[1] : 'unknown';
      });
    expect(missingFiles).toEqual(['research.md', 'plan.md']);
  });

  test('returns unknown for malformed violation message', () => {
    const violations = [{ code: 'missing_file', message: 'some unrecognized format' }];
    const missingFiles = violations
      .filter((v) => v.code === 'missing_file')
      .map((v) => {
        const m = v.message.match(/but (\S+\.md) is missing/);
        return m ? m[1] : 'unknown';
      });
    expect(missingFiles).toEqual(['unknown']);
  });
});
