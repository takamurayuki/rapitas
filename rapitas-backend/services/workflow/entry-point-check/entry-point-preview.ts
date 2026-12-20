/**
 * entry-point-preview
 *
 * The production-entry check as the implementer's self-check sees it (task
 * 2130): the same rows the check after the implementer would return, while
 * there is still time to fix them. Read-only — only entry-point-hold.ts records
 * a return — and not limited to a workflow status, because the implementer
 * calls the self-check in `plan_approved` or `research_done`.
 */
import { createLogger } from '../../../config/logger';
import { parseEntryPoints, type EntryPointRow } from '../entry-point-table';
import type { HandoffDecision } from '../self-check/self-check-handoff';
import { rowKey } from './entry-point-match';
import {
  ENTRY_POINT_HOLD_CAUSE,
  matchChangedTests,
  readPlanRow,
  returnedKeys,
} from './entry-point-read';

const log = createLogger('workflow:entry-point-check');

/** Rows no changed test mentions, split by whether they were returned before. */
export interface EntryPreview {
  blocked: EntryPointRow[];
  returned: EntryPointRow[];
}

async function returnRecords(taskId: number): Promise<Array<{ metadata: unknown }>> {
  const { prisma } = await import('../../../config');
  return prisma.workflowTransition.findMany({
    where: { taskId, cause: ENTRY_POINT_HOLD_CAUSE },
    select: { metadata: true },
  });
}

/**
 * Judge the plan's entry rows without recording anything. Whatever cannot be
 * read passes; never throws.
 *
 * @param taskId - Task / タスクID
 * @param worktreePath - Task worktree / worktree
 * @returns Missing rows, empty when nothing can be established / 欠けた行
 */
export async function previewEntryRows(
  taskId: number,
  worktreePath: string,
): Promise<EntryPreview> {
  const nothing: EntryPreview = { blocked: [], returned: [] };
  try {
    const table = parseEntryPoints(await readPlanRow(taskId));
    if (table.status !== 'ok') return nothing;
    const missing = (await matchChangedTests(taskId, table.rows, worktreePath))?.missing ?? [];
    if (missing.length === 0) return nothing;
    const seen = returnedKeys(await returnRecords(taskId));
    // An unreadable record means the later check returns nothing either.
    if (!seen) return nothing;
    return {
      blocked: missing.filter((row) => !seen.has(rowKey(row))),
      returned: missing.filter((row) => seen.has(rowKey(row))),
    };
  } catch (err) {
    log.warn({ err, taskId }, '[entry-point] not previewed');
    return nothing;
  }
}

const describeRows = (lead: string, rows: EntryPointRow[]): string =>
  [
    lead,
    ...rows.map(
      (row) => `- 部品: ${row.component} / 本番の入口: ${row.entry} / テスト名: ${row.test}`,
    ),
  ].join('\n');

/**
 * Add the preview to a handoff decision.
 *
 * @param decision - The self-check's own decision / 自己点検の判定
 * @param preview - Missing entry rows / 欠けた行
 * @returns The decision with the rows as a blocker or a note / 行を加えた判定
 */
export function mergeEntryPreview(
  decision: HandoffDecision,
  preview: EntryPreview,
): HandoffDecision {
  const blockers = [...decision.blockers];
  const notes = [...decision.notes];
  if (preview.blocked.length > 0) {
    blockers.push({
      kind: 'missing_entry_point_test',
      detail: describeRows(
        '本番の入口を通すテストが差分に無い。部品を直接呼ぶテストではなく、入口から呼ぶテストを書き、run-verification をやり直す',
        preview.blocked,
      ),
    });
  }
  if (preview.returned.length > 0) {
    notes.push({
      kind: 'entry_point_returned',
      detail: describeRows('次の行は一度差し戻し済みのため止めない', preview.returned),
    });
  }
  return { ready: blockers.length === 0, blockers, notes };
}
