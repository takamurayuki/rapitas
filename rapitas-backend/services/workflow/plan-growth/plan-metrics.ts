/**
 * Plan Metrics
 *
 * Measures the size of one plan.md version: declared files, checklist items,
 * subsystems (groups of work) and the estimated changed-line count. Pure
 * functions only; recording lives in plan-version-record.ts and judging growth
 * against a baseline is not this module's job (task 1622).
 */
import { extractPlanDeclaredFiles } from '../plan-declared-files';
import { measurePlanSize } from '../plan-size-policy';
import {
  isProductFile,
  normalizeFitPath,
  subsystemOf,
} from '../task-fit/auto-split/task-fit-measure';

/** Size of one plan version. */
export interface PlanVersionMetrics {
  /** Declared files (directories excluded), tests included. */
  declaredFileCount: number;
  /** Checkbox items in the implementation-checklist section. */
  checklistItemCount: number;
  /** Distinct subsystems of the declared product files. */
  subsystemCount: number;
  /** The subsystem keys, sorted. */
  subsystems: string[];
  /** Estimated changed lines written in the plan, or null when none is written. */
  estimatedChangedLines: number | null;
}

// Label first, then up to a few non-digit characters (「: 約」, 「 ~」) before the number.
const ESTIMATE_RE =
  /(?:変更行数の見積もり|推定変更行数|変更行数|estimated\s+(?:changed\s+)?lines(?:\s+changed)?)[^\d\n]{0,12}?(\d[\d,]*)/i;

/**
 * Read the estimated changed-line count a plan states.
 *
 * @param content - plan.md text / plan.md の内容
 * @returns The first stated number, or null when no estimate is written / 記載された最初の数値。無ければ null
 */
export function parseEstimatedChangedLines(content: string): number | null {
  const m = ESTIMATE_RE.exec(content);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Measure one plan version.
 *
 * @param content - plan.md text / plan.md の内容
 * @returns The four measures (and the subsystem keys) / 4つの量とサブシステムのキー
 */
export function measurePlanVersionMetrics(content: string): PlanVersionMetrics {
  const files = [
    ...new Set(
      extractPlanDeclaredFiles(content)
        .filter((p) => !p.endsWith('/'))
        .map(normalizeFitPath)
        .filter(Boolean),
    ),
  ];
  const subsystems = [...new Set(files.filter(isProductFile).map(subsystemOf))]
    .filter(Boolean)
    .sort();
  return {
    declaredFileCount: files.length,
    checklistItemCount: measurePlanSize(content).checklistItems,
    subsystemCount: subsystems.length,
    subsystems,
    estimatedChangedLines: parseEstimatedChangedLines(content),
  };
}
