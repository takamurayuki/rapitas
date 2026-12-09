/**
 * scope-deferral-log
 *
 * Records the candidates a selection passed over because their plan files overlap an open
 * auto-PR (task 573 B3), for the head and the companion selection alike.
 * It does not decide the deferral; auto-run-selection-parallel and auto-run-selection do.
 */
import { logCycleEvent } from '../../observability';
import { openPrFilesExcept, overlappingFiles } from './auto-run-scope-overlap';
import type { ScopeOverlapContext, SelectionResult } from './auto-run-selection-types';

const MAX_FILES = 20;

type Emit = (name: 'task.deferred', fields: Record<string, unknown>) => void;

/**
 * Record why each passed-over candidate was deferred: the open PRs and the overlapping files.
 *
 * NOTE: Recorded on every call, like the parallel refusals: a reused selection must leave the
 * same lines as a fresh one. The files are listed only when a task was chosen: a refusal may be
 * a reused one, which must not read any plan (selection-reuse.equivalence.sqlite.test).
 *
 * @param themeId - Theme / テーマID
 * @param result - What the selection returned / 選定の結果
 * @param scopeOverlap - Open-PR context of the selection / 開いている PR の情報
 * @param prNumbers - Open auto-PRs of the repository / 開いている自動 PR の番号
 * @param role - Which selection deferred them / 選定の種類
 * @param emit - Event sink; tests only / 記録先（テスト用）
 */
export async function logScopeDeferrals(
  themeId: number,
  result: Pick<SelectionResult, 'found' | 'deferred'> & { taskId?: number },
  scopeOverlap: ScopeOverlapContext | null | undefined,
  prNumbers: number[],
  role: 'head' | 'companion',
  emit: Emit = logCycleEvent,
): Promise<void> {
  const deferred = result.deferred ?? [];
  if (deferred.length === 0 || !scopeOverlap) return;
  const selected = result.found ? (result.taskId ?? null) : null;
  for (const deferredId of deferred) {
    const planFiles = result.found
      ? await scopeOverlap.getPlanFiles(deferredId).catch(() => [] as string[])
      : null;
    emit('task.deferred', {
      theme: themeId,
      task: deferredId,
      cause: 'scope_overlap',
      role,
      prNumbers,
      ...(planFiles && {
        files: overlappingFiles(planFiles, openPrFilesExcept(scopeOverlap, deferredId)).slice(
          0,
          MAX_FILES,
        ),
      }),
      selected,
      msg: 'candidate deferred — plan files overlap an open auto-PR',
    });
  }
}
