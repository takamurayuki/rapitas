/**
 * companion-skip-ids
 *
 * The task ids companion selection must never pick: blocked, already finished
 * and halted tasks of the theme (task 1683). The finished ones are limited to
 * rows the candidate query can return, so the read does not grow with the
 * number of done tasks; a row that became a candidate after that read is caught
 * by re-reading the judged candidates. Not responsible for the running tasks or
 * repository peers the caller also excludes.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { timeStage } from '../tick/tick-stage-timer';
import type { SelectionResult } from '../auto-run-selection-types';
import { usesLegacyTickReads } from './tick-read-mode';

const log = createLogger('companion-skip-ids');

const TERMINAL_WORKFLOW_STATUSES = ['verify_done', 'completed'];
// The only statuses fetchSelectionCandidates returns.
const CANDIDATE_STATUSES = ['todo', 'in-progress'];

/**
 * Read the ids to exclude from a theme's companion candidates. A failed read
 * contributes no ids, as before.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme / テーマID
 * @returns Task ids, possibly repeated / 除外するタスクID（重複あり）
 */
export async function loadCompanionSkipTaskIds(
  prisma: PrismaClient,
  themeId: number,
): Promise<number[]> {
  return timeStage('candidate_fetch', async () => {
    // A re-run needs the head path's stale-terminal reset; leave it to the head.
    const finished = { workflowStatus: { in: TERMINAL_WORKFLOW_STATUSES } };
    const skipRows = await prisma.task
      .findMany({
        where: {
          themeId,
          OR: [
            { status: 'blocked' },
            usesLegacyTickReads() ? finished : { status: { in: CANDIDATE_STATUSES }, ...finished },
          ],
        },
        select: { id: true },
      })
      .catch(() => [] as Array<{ id: number }>);
    const halted = await (
      prisma.task as unknown as {
        findMany: (args: unknown) => Promise<Array<{ id: number }>>;
      }
    )
      .findMany({ where: { themeId, haltReason: { not: null } }, select: { id: true } })
      .catch(() => [] as Array<{ id: number }>);
    return [...skipRows.map((t) => t.id), ...halted.map((t) => t.id)];
  });
}

/** Ids the selection judged: the pick, the refused and the passed over. */
function judgedIds(result: SelectionResult): number[] {
  return [
    ...(result.found ? [result.taskId] : []),
    ...(result.rejected ?? []).map((r) => r.taskId),
    ...(result.deferred ?? []),
  ];
}

/** Which of the ids are finished now. A failed read says none. */
async function readFinishedIds(prisma: PrismaClient, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  try {
    // Counted with the candidate fetch it corrects; at most the judged candidates (<= 100).
    const rows = await timeStage('candidate_fetch', () =>
      prisma.task.findMany({
        where: { id: { in: ids }, workflowStatus: { in: TERMINAL_WORKFLOW_STATUSES } },
        select: { id: true, workflowStatus: true },
      }),
    );
    // Checked again here: a client that ignores `where` must not drop open candidates.
    return rows
      .filter((r) => TERMINAL_WORKFLOW_STATUSES.includes(r.workflowStatus ?? ''))
      .map((r) => r.id);
  } catch (err) {
    log.warn({ err, ids }, 'stale-terminal re-read failed — keeping the selection');
    return [];
  }
}

/**
 * Run a selection and repeat it without any judged candidate that turned out to
 * be finished, so the answer is the one the pre-task read (every finished row
 * excluded up front) would have given in the same tick.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param skipIds - Ids already excluded / 除外済みのID
 * @param select - The selection for a given exclusion list / 除外IDを受ける選定
 * @returns The first result that judged no newly finished candidate / 選定結果
 * @throws {Error} When `select` throws / 選定が失敗した場合
 */
export async function selectExcludingStaleTerminal(
  prisma: PrismaClient,
  skipIds: number[],
  select: (skipIds: number[]) => Promise<SelectionResult>,
): Promise<SelectionResult> {
  let excluded = skipIds;
  let result = await select(excluded);
  // The pre-task read already excluded every finished row.
  if (usesLegacyTickReads()) return result;
  for (;;) {
    const finished = await readFinishedIds(prisma, judgedIds(result));
    // Only new ids repeat the selection, so the exclusion grows and the loop ends.
    const fresh = finished.filter((id) => !excluded.includes(id));
    if (fresh.length === 0) return result;
    log.info({ taskIds: fresh }, 'finished candidates dropped — selecting again');
    excluded = [...excluded, ...fresh];
    result = await select(excluded);
  }
}
