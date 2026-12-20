/**
 * entry-point-read
 *
 * The reads and the matching shared by the check after the implementer
 * (entry-point-hold.ts) and the self-check preview (entry-point-preview.ts),
 * so both judge the same input. Read-only: it writes nothing.
 *
 * NOTE: Must not import self-check-apply or entry-point-deps (import cycle).
 * DB modules stay lazy because the postprocess tests mock `config`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isCoverageTestFile } from '../../agents/verification/coverage-test-files';
import type { EntryPointRow } from '../entry-point-table';
import { evaluateEntryRows, type EntryRowEvaluation } from './entry-point-match';

/** WorkflowTransition cause of a return to the implementer. */
export const ENTRY_POINT_HOLD_CAUSE = 'entry_point_hold';

/** How the changed test files are listed and read. */
export interface EntryTestIo {
  changedFiles(
    taskId: number,
    worktreePath: string,
  ): Promise<Array<{ filename: string; status: string }>>;
  readTestFile(path: string): Promise<string>;
}

/**
 * The keys of every row already returned to the implementer.
 *
 * @param records - `entry_point_hold` transitions / 差し戻しの記録
 * @returns Row keys, or null when a record cannot be read / 行のキー（読めなければ null）
 */
export function returnedKeys(records: Array<{ metadata: unknown }>): Set<string> | null {
  const keys = new Set<string>();
  try {
    for (const record of records) {
      const { rows } = JSON.parse(String(record.metadata)) as { rows: Array<{ key: string }> };
      for (const row of rows) keys.add(row.key);
    }
    return keys;
  } catch {
    return null;
  }
}

/**
 * The stored plan row. Never falls back to legacy files, which would write.
 *
 * @param taskId - Task / タスクID
 * @returns Plan text, or null without a row / 計画（行が無ければ null）
 */
export async function readPlanRow(taskId: number): Promise<string | null> {
  const { prisma } = await import('../../../config');
  const row = await prisma.workflowFile.findUnique({
    where: { taskId_fileType: { taskId, fileType: 'plan' } },
    select: { content: true },
  });
  return row?.content ?? null;
}

/**
 * The files changed since the task's fork point.
 *
 * @param taskId - Task / タスクID
 * @param worktreePath - Task worktree / worktree
 * @returns Changed files / 変更ファイル
 * @throws {Error} When the diff cannot be fetched / 差分を取得できない場合
 */
export async function changedFilesOfTask(taskId: number, worktreePath: string) {
  const { resolvePreferredBaseBranch } = await import('../../task/task-resolver');
  const { getDiff } = await import('../../agents/orchestrator/git-operations/core/diff-structured');
  const base = await resolvePreferredBaseBranch(taskId);
  // Same fork point as the diff review; strict so a failure is not "no tests".
  return getDiff(worktreePath, undefined, base ?? undefined, { strict: true });
}

/** Production reads: git and the worktree. */
export const DEFAULT_ENTRY_TEST_IO: EntryTestIo = {
  changedFiles: changedFilesOfTask,
  readTestFile: (path) => readFile(path, 'utf8'),
};

/**
 * Match the rows against the changed test files.
 *
 * @param taskId - Task / タスクID
 * @param rows - Rows of the plan's entry table / 表の行
 * @param worktreePath - Task worktree / worktree
 * @param io - How to list and read the tests / 読み取り方
 * @param onStage - Told which read is about to happen / 次に行う読み取りの通知
 * @returns The evaluation, or null when no test changed / 照合結果（テストの変更が無ければ null）
 * @throws {Error} When the diff or a test file cannot be read / 読み取りに失敗した場合
 */
export async function matchChangedTests(
  taskId: number,
  rows: readonly EntryPointRow[],
  worktreePath: string,
  io: EntryTestIo = DEFAULT_ENTRY_TEST_IO,
  onStage: (stage: 'diff_unreadable' | 'test_unreadable') => void = () => {},
): Promise<EntryRowEvaluation | null> {
  onStage('diff_unreadable');
  const tests = (await io.changedFiles(taskId, worktreePath)).filter(
    (file) => file.status !== 'deleted' && isCoverageTestFile(file.filename),
  );
  // No test at all is the coverage gate's finding, not this check's.
  if (tests.length === 0) return null;
  onStage('test_unreadable');
  const contents = await Promise.all(
    tests.map((file) => io.readTestFile(join(worktreePath, file.filename))),
  );
  return evaluateEntryRows(rows, contents);
}
