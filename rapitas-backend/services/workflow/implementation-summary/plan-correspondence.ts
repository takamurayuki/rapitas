/**
 * plan-correspondence
 *
 * Compares the files a plan names with the files actually changed. Pure; not
 * responsible for reading the plan or the changes.
 */
import { parsePlanFiles } from '../../agents/verification/scope-check';
import { extractPlanDeclaredFiles } from '../plan-declared-files';
import { isLikelyFile } from '../auto-run/parallel/plan-file-tokens';

/** Whether the comparison could be made. */
export type PlanStatus = 'ok' | 'no_plan' | 'no_files' | 'unknown';

/** Both directions of the mismatch. */
export interface PlanCorrespondence {
  status: PlanStatus;
  /** Planned but not changed. / 計画にあって触っていない */
  untouched: string[];
  /** Changed but not planned. / 計画にないのに触った */
  unplanned: string[];
}

function planTargets(plan: string): string[] {
  const all = parsePlanFiles(plan);
  const declared = new Set(extractPlanDeclaredFiles(plan));
  if (declared.size > 0) return all.filter((p) => declared.has(p));
  // parsePlanFiles adds every file's parent directory; kept, those would make
  // each unplanned sibling look planned.
  return all.filter((p) => !p.endsWith('/') && isLikelyFile(p));
}

function covers(planned: string, changed: string): boolean {
  if (planned.endsWith('/')) {
    const dir = planned.replace(/\/+$/, '');
    return dir !== '' && `/${changed}`.includes(`/${dir}/`);
  }
  if (changed === planned) return true;
  if (planned.includes('/')) {
    return changed.endsWith(`/${planned}`) || planned.endsWith(`/${changed}`);
  }
  return changed.split('/').pop() === planned;
}

/**
 * Compare a plan with the changed files.
 *
 * @param plan - plan.md text, if any. / plan.mdの本文
 * @param changed - Changed paths, or null when they could not be read. / 変更ファイル（読めなければnull）
 * @returns Status and both mismatch lists. / 判定状態と差分一覧
 */
export function correspondPlan(
  plan: string | null | undefined,
  changed: string[] | null,
): PlanCorrespondence {
  const empty = (status: PlanStatus) => ({ status, untouched: [], unplanned: [] });
  // Unknown changes must not turn every planned file into "untouched".
  if (changed === null) return empty('unknown');
  if (!plan?.trim()) return empty('no_plan');
  const targets = planTargets(plan);
  if (targets.length === 0) return empty('no_files');
  return {
    status: 'ok',
    untouched: targets.filter((t) => !changed.some((c) => covers(t, c))),
    unplanned: changed.filter((c) => !targets.some((t) => covers(t, c))),
  };
}
