/**
 * research-file-fit
 *
 * Decides whether a just-researched task must be judged by its declared files
 * at research time (#1632): its report has no purposes and its effective mode
 * settings run no planner, so no plan stage will ever judge it. Not
 * responsible for the judgement itself (file-split-settle.ts).
 */
import { normalizeFitPath } from '../auto-split/task-fit-measure';
import type { TaskFit } from '../task-fit';
import type { StoredTaskFit } from '../task-fit-apply';
import { taskFitQuestions, type TaskFitQuestions } from '../task-fit-question';

/** Where the file list came from; `none` means it could not be read at all. */
export type FileListSource = 'task_fit' | 'fence' | 'fallback' | 'none';

/** Everything the research-time judgement needs, kept on a pending question. */
export interface ResearchFileFit {
  mode: string;
  includePlan: false;
  /** Null when no list could be read: the size is unknown, never zero. */
  files: string[] | null;
  fileSource: FileListSource;
  purposeUnreadable: 'no_readable_block' | 'no_purposes';
}

const unique = (files: string[]) => [...new Set(files.map(normalizeFitPath).filter(Boolean))];

/**
 * The research-time file check for this task, or null when it does not apply:
 * the report names purposes, or the effective settings include a plan stage
 * (which judges the first plan instead).
 *
 * @param input - Research text, its parsed block and the task's mode / 調査・申告・モード
 * @returns The check's input, or null / 判定の入力（対象外なら null）
 */
export async function resolveResearchFileFit(input: {
  researchMd: string;
  fit: TaskFit | null;
  workflowMode: string | null | undefined;
}): Promise<ResearchFileFit | null> {
  const { researchMd, fit } = input;
  if (fit && fit.purposes.length > 0) return null;
  // NOTE: The same resolution the role resolver uses, so the check runs exactly
  // when the next role skips the planner — not by mode name.
  const { narrowWorkflowMode } = await import('../../workflow-types.guards.generated');
  const { getModeSettings } = await import('../../workflow-mode-config');
  const settings = await getModeSettings(narrowWorkflowMode(input.workflowMode));
  if (settings.includePlan) return null;
  const purposeUnreadable: ResearchFileFit['purposeUnreadable'] = fit
    ? 'no_purposes'
    : 'no_readable_block';
  const base = { mode: settings.mode, includePlan: false as const, purposeUnreadable };
  const declared = unique(fit?.plannedFiles ?? []);
  if (declared.length > 0) return { ...base, files: declared, fileSource: 'task_fit' };
  // Only an explicit declaration or change-file section, never paths guessed from prose.
  const { parsePlanDeclaration } = await import('../../plan-deviation/declaration-parser');
  const parsed = parsePlanDeclaration(researchMd);
  const files = unique(parsed.declaration.files);
  if (files.length === 0) return { ...base, files: null, fileSource: 'none' };
  return { ...base, files, fileSource: parsed.source === 'fence' ? 'fence' : 'fallback' };
}

/**
 * The questions a person still gets when the file check owns the size: the
 * design choices only, without the older size question.
 *
 * @param fit - The report that stopped, if any / 止まった申告
 * @returns Shown questions and what to keep, or null when nothing is left / 質問と保存内容
 */
export function designOnlyQuestions(
  fit: TaskFit | null,
): { shown: TaskFitQuestions; stored: StoredTaskFit } | null {
  if (!fit || fit.openDecisions.length === 0) return null;
  const verdict = { oversized: false, stop: true, reasons: ['open_decisions'] };
  return {
    shown: taskFitQuestions(fit, verdict),
    stored: { split: [], openDecisions: fit.openDecisions },
  };
}

const SOURCES = new Set<string>(['task_fit', 'fence', 'fallback', 'none']);
const UNREADABLE = new Set<string>(['no_readable_block', 'no_purposes']);

/**
 * The check a question kept on record (`fileFitPending`), confirmed against
 * the settings now: used when the report itself cannot be read at answer time.
 *
 * @param stored - The kept `fileFitPending` / 保存した保留情報
 * @param workflowMode - The task's mode now / 現在のモード
 * @returns The check's input; null only when a plan stage now runs / 判定の入力（計画段階が担うときだけ null）
 */
export async function reconfirmStoredFileFit(
  stored: unknown,
  workflowMode: string | null | undefined,
): Promise<ResearchFileFit | null> {
  const { narrowWorkflowMode } = await import('../../workflow-types.guards.generated');
  const { getModeSettings } = await import('../../workflow-mode-config');
  const settings = await getModeSettings(narrowWorkflowMode(workflowMode));
  if (settings.includePlan) return null;
  const base = { mode: settings.mode, includePlan: false as const };
  const o = (stored ?? null) as Partial<ResearchFileFit> | null;
  const files =
    o && typeof o === 'object'
      ? o.files === null
        ? null
        : Array.isArray(o.files)
          ? unique(o.files.map(String))
          : undefined
      : undefined;
  if (
    !o ||
    files === undefined ||
    !SOURCES.has(String(o.fileSource)) ||
    !UNREADABLE.has(String(o.purposeUnreadable))
  ) {
    // NOTE: A kept record that cannot be read says a check was due but not
    // what to count: the size is unknown, never zero, so it is asked about.
    return { ...base, files: null, fileSource: 'none', purposeUnreadable: 'no_readable_block' };
  }
  return {
    ...base,
    files: files && files.length > 0 ? files : null,
    fileSource: o.fileSource as FileListSource,
    purposeUnreadable: o.purposeUnreadable as ResearchFileFit['purposeUnreadable'],
  };
}
