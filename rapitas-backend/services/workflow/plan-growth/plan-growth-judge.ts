/**
 * Plan Growth Judge
 *
 * Decides whether a re-planned version has grown past its baseline (task 1622).
 * Pure: reading the baseline and carving the growth out live elsewhere.
 *
 * "Added" counts files not in the baseline (nor already allowed), not the
 * difference in counts, so a version that swaps files is caught too.
 */

/** More added files than this grows the plan (T1). */
export const GROWTH_MAX_ADDED_FILES = 5;
/** More added files than this percentage of the baseline grows the plan (T2). */
export const GROWTH_MAX_ADDED_PERCENT = 30;
/** More declared files than this, larger than the baseline, grows the plan (T3). */
export const GROWTH_HARD_FILE_LIMIT = 25;
/** More distinct versions after the baseline than this grows the plan (T4). */
export const GROWTH_MAX_REVISIONS = 3;

/** Which threshold was crossed. */
export type GrowthReason = 'T1' | 'T2' | 'T3' | 'T4';

/** Input of judgePlanGrowth. */
export interface PlanGrowthInput {
  baselineFiles: string[];
  /** Files an earlier growth was allowed to add. */
  allowedFiles: string[];
  currentFiles: string[];
  /** sha256 of each version recorded after the baseline. */
  versionShasAfterBaseline: string[];
  baselineSha: string;
}

/** Verdict of judgePlanGrowth. */
export interface PlanGrowthVerdict {
  grown: boolean;
  /** Files outside the baseline and the allowed set, sorted. */
  added: string[];
  reasons: GrowthReason[];
  /** Distinct versions after the baseline, the baseline's own content excluded. */
  distinctRevisions: number;
}

/**
 * Judge a version against its baseline.
 *
 * @param input - Baseline, allowed and current files, later versions / 基準・許可済み・現在の版
 * @returns Whether it grew, the added files and the crossed thresholds / 判定
 */
export function judgePlanGrowth(input: PlanGrowthInput): PlanGrowthVerdict {
  const known = new Set([...input.baselineFiles, ...input.allowedFiles]);
  const current = [...new Set(input.currentFiles)];
  const added = current.filter((f) => !known.has(f)).sort();
  const baselineCount = new Set(input.baselineFiles).size;
  const distinctRevisions = new Set(
    input.versionShasAfterBaseline.filter((s) => s !== input.baselineSha),
  ).size;
  const reasons: GrowthReason[] = [];
  if (added.length > 0) {
    if (added.length > GROWTH_MAX_ADDED_FILES) reasons.push('T1');
    // Integer form of added > baseline * 30%, so exactly 30% never rounds over.
    if (added.length * 100 > baselineCount * GROWTH_MAX_ADDED_PERCENT) reasons.push('T2');
    if (current.length > GROWTH_HARD_FILE_LIMIT && current.length > baselineCount) {
      reasons.push('T3');
    }
    if (distinctRevisions > GROWTH_MAX_REVISIONS) reasons.push('T4');
  }
  return { grown: reasons.length > 0, added, reasons, distinctRevisions };
}
