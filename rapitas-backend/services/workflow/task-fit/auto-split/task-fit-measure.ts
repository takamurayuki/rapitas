/**
 * task-fit-measure
 *
 * Measures a task from the researcher's `json task-fit` block and decides
 * whether to split it by purpose (#1614): the file count, the number of
 * independent purposes, the subsystems and the protected paths. Pure — filing
 * the follow-up tasks lives in task-fit-split.ts.
 */
import { PLAN_MAX_CHANGED_FILES } from '../../plan-size-policy';
import { findProtectedPlanPaths } from '../../protected-plan-paths';
import type { TaskFit } from '../task-fit';

// NOTE: The plan-size warning limit; measured 2026-11-29 over 47 tasks, those
// over 15 declared files averaged 5.7+ bounces against 4.4 for 1-5.
/** Files above which a single-purpose task is recorded as large. */
export const TASK_FIT_SPLIT_FILE_LIMIT = PLAN_MAX_CHANGED_FILES;
// NOTE: 26+ declared files completed 1 task in 3 (14.0 bounces, 8 replans), so
// over this a multi-purpose task is split even when declared indivisible.
/** Files above which a multi-purpose task is always split. */
export const TASK_FIT_HARD_FILE_LIMIT = 25;
// NOTE: service + route + frontend is one ordinary feature; three product
// subsystems is where 1575-shaped tasks start.
/** Product subsystems that count a single-purpose task as large. */
export const TASK_FIT_SUBSYSTEM_LIMIT = 3;

/** One independent purpose the researcher reports. */
export interface FitPurpose {
  id: string;
  title: string;
  scope: string;
  files: string[];
  /** Copied word for word from the task's criteria. */
  acceptanceCriteria: string[];
  /** Ids of purposes that must be done first. */
  dependsOn: string[];
  /** 1-based rows of the parent's boundary table this purpose covers; absent copies all. */
  boundaryRows?: number[];
}

/** The four measures recorded after research. */
export interface TaskFitMetrics {
  fileCount: number;
  /** Null when the researcher reported no purposes. */
  independentPurposeCount: number | null;
  subsystemCount: number;
  protectedPathCount: number;
  subsystems: string[];
  protectedPaths: string[];
}

/** Why a task that could be split is kept whole. */
export type TaskFitKeepReason =
  | 'split_child'
  | 'already_split'
  | 'indivisible'
  | 'mechanical'
  | 'single_purpose_large';

/** The split decision. `legacy` hands the task to the older size question. */
export interface TaskFitSplitDecision {
  action: 'split' | 'keep' | 'pass' | 'legacy';
  reasons: string[];
  keepReason?: TaskFitKeepReason;
  keepReasonText?: string;
  metrics: TaskFitMetrics;
  /** Groups of purposes that share product files, in the reported order. */
  groups: FitPurpose[][];
}

const text = (v: unknown) => (typeof v === 'string' ? v.replace(/```/g, '').trim() : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown) => [...new Set(list(v).map(text).filter(Boolean))];

/**
 * Normalise a path as written by the researcher.
 *
 * @param path - Path as written / 申告されたパス
 * @returns Forward-slash path without a leading ./ or spaces / 正規化したパス
 */
export function normalizeFitPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/\s+/g, '')
    .replace(/^(\.\/)+/, '');
}

/**
 * Whether a path is product code: tests, docs and message files are not.
 *
 * @param path - Normalised path / 正規化したパス
 * @returns True for product code / 製品コードなら true
 */
export function isProductFile(path: string): boolean {
  const p = path.toLowerCase();
  if (/\.(test|spec)\./.test(p)) return false;
  if (/(^|\/)(__tests__|tests|test|docs)\//.test(p)) return false;
  if (/\.mdx?$/.test(p)) return false;
  return !/(^|\/)messages\//.test(p);
}

/**
 * The subsystem a product file belongs to.
 *
 * @param path - Normalised path / 正規化したパス
 * @returns Subsystem key / サブシステムのキー
 */
export function subsystemOf(path: string): string {
  const seg = path.split('/').filter(Boolean);
  if (seg[0] === 'rapitas-backend') {
    if ((seg[1] === 'services' || seg[1] === 'routes') && seg.length > 3) {
      return seg.slice(0, 3).join('/');
    }
    return seg.length > 2 ? seg.slice(0, 2).join('/') : 'rapitas-backend';
  }
  return seg[0] ?? '';
}

/** Integers only; anything else is not a row number and is not carried. */
function boundaryRowsOf(raw: unknown): { boundaryRows?: number[] } {
  if (!Array.isArray(raw)) return {};
  const rows = raw.filter((n): n is number => typeof n === 'number' && Number.isInteger(n));
  return rows.length > 0 ? { boundaryRows: rows } : {};
}

/**
 * The researcher's purposes. An id is given when missing and made unique;
 * a purpose without files or criteria cannot be split off and is dropped.
 *
 * @param raw - `purposes` of the block / 申告の purposes
 * @returns Usable purposes / 使える目的
 */
export function parsePurposes(raw: unknown): FitPurpose[] {
  const used = new Set<string>();
  return list(raw).flatMap((p, i): FitPurpose[] => {
    const o = (p ?? {}) as Record<string, unknown>;
    const files = strings(o.files).map(normalizeFitPath);
    const acceptanceCriteria = strings(o.acceptanceCriteria);
    if (files.length === 0 || acceptanceCriteria.length === 0) return [];
    const base = text(o.id).replace(/\s+/g, '-') || `p${i + 1}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    const title = text(o.title) || id;
    return [
      {
        id,
        title,
        scope: text(o.scope) || title,
        files: [...new Set(files)],
        acceptanceCriteria,
        dependsOn: strings(o.dependsOn),
        ...boundaryRowsOf(o.boundaryRows),
      },
    ];
  });
}

/**
 * Purposes grouped when they share a product file (union-find); a shared test,
 * doc or message file does not join them.
 *
 * @param purposes - Reported purposes / 申告の目的
 * @returns Groups in the order of their first purpose / 群
 */
export function groupPurposes(purposes: FitPurpose[]): FitPurpose[][] {
  const parent = purposes.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map<string, number>();
  purposes.forEach((p, i) => {
    for (const f of p.files.filter(isProductFile)) {
      const j = owner.get(f);
      if (j === undefined) owner.set(f, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, FitPurpose[]>();
  purposes.forEach((p, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), p]);
  });
  return [...groups.values()];
}

/** Every file of the report, normalised and unique. */
export function allFitFiles(fit: Pick<TaskFit, 'plannedFiles' | 'purposes'>): string[] {
  const all = [...fit.plannedFiles, ...(fit.purposes ?? []).flatMap((p) => p.files)];
  return [...new Set(all.map(normalizeFitPath).filter(Boolean))];
}

/**
 * The four measures of a report.
 *
 * @param fit - The researcher's report / 調査の申告
 * @returns The measures / 4指標
 */
export function measureTaskFit(fit: Pick<TaskFit, 'plannedFiles' | 'purposes'>): TaskFitMetrics {
  const files = allFitFiles(fit);
  const subsystems = [...new Set(files.filter(isProductFile).map(subsystemOf))].sort();
  // Wrapped as a declaration so the protected-path rules are not kept twice.
  const declaration = JSON.stringify({ version: 1, files, commands: [], externalHosts: [] });
  const protectedPaths = findProtectedPlanPaths(
    '```json:plan-declaration\n' + declaration + '\n```',
  );
  const purposes = fit.purposes ?? [];
  return {
    fileCount: files.length,
    independentPurposeCount: purposes.length > 0 ? groupPurposes(purposes).length : null,
    subsystemCount: subsystems.length,
    protectedPathCount: protectedPaths.length,
    subsystems,
    protectedPaths,
  };
}

/** What the decision needs besides the report. */
export interface TaskFitSplitContext {
  /** The task was filed by a split (its description carries the marker). */
  isSplitChild: boolean;
  /** The task was already split once. */
  alreadySplit: boolean;
}

/**
 * Whether to split a task by purpose. The first matching row decides.
 *
 * @param fit - The researcher's report / 調査の申告
 * @param ctx - The task's split history / 分割の履歴
 * @returns The decision / 判定
 */
export function decideTaskFitSplit(fit: TaskFit, ctx: TaskFitSplitContext): TaskFitSplitDecision {
  const metrics = measureTaskFit(fit);
  const purposes = fit.purposes ?? [];
  const groups = purposes.length > 0 ? groupPurposes(purposes) : [];
  const keep = (keepReason: TaskFitKeepReason, keepReasonText: string): TaskFitSplitDecision => ({
    action: 'keep',
    reasons: [],
    keepReason,
    keepReasonText,
    metrics,
    groups,
  });
  if (ctx.isSplitChild) return keep('split_child', 'このタスクは分割で作られたタスク');
  if (ctx.alreadySplit) return keep('already_split', 'このタスクは既に分割済み');
  if (purposes.length === 0) return { action: 'legacy', reasons: [], metrics, groups };
  const split = (reasons: string[]): TaskFitSplitDecision => ({
    action: 'split',
    reasons,
    metrics,
    groups,
  });
  if (groups.length >= 2) {
    if (metrics.fileCount > TASK_FIT_HARD_FILE_LIMIT) return split(['purposes', 'over_hard_limit']);
    if (fit.indivisibleReason) return keep('indivisible', fit.indivisibleReason);
    return split(['purposes']);
  }
  if (fit.mechanicalChange) return keep('mechanical', fit.mechanicalChange.reason);
  if (
    metrics.fileCount > TASK_FIT_SPLIT_FILE_LIMIT ||
    metrics.subsystemCount >= TASK_FIT_SUBSYSTEM_LIMIT
  ) {
    return keep(
      'single_purpose_large',
      `目的は1つ。ファイル ${metrics.fileCount} 件、サブシステム ${metrics.subsystemCount} 件`,
    );
  }
  return { action: 'pass', reasons: [], metrics, groups };
}
