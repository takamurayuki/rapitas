/**
 * workflow-tab-selection
 *
 * Pure helper deciding which workflow tabs are worth showing for a task. No
 * React / side effects. Does not decide which tab is ACTIVE — see useWorkflowViewer.
 */

/** Minimal shape needed to filter a tab list (the real tabs carry labels/icons too). */
export interface WorkflowTabLike {
  id: string;
}

/** Inputs that narrow the tab list. */
export interface WorkflowTabSelectionOptions {
  /**
   * The task skips the multi-phase workflow: one agent implements directly
   * (see instruction-builder.ts), so research.md / plan.md never exist.
   */
  workflowDisabled: boolean;
  /** A live question, a saved question.md, or a workflow paused on an answer. */
  hasPendingQuestion: boolean;
  /**
   * Which tabs actually have a saved file. A workflow-disabled task keeps any
   * tab whose artifact EXISTS — see selectWorkflowTabs. / 実ファイルの有無
   */
  tabHasContent?: Record<string, boolean>;
  /** Effective workflow status; decides the implement tab. / 実効状態 */
  effectiveStatus?: string | null;
  /** Changed files in the implementation summary. / 変更ファイル数 */
  changedFileCount?: number;
  /** An implementer ran at some point, whatever the status is now. / 実装が走ったか */
  implementerRan?: boolean | null;
  /** Resolving commits were found on another PR. / 相手のPRの解消コミットがある */
  hasConflictWork?: boolean;
}

// Statuses at which implementation has started even before any file changed.
const IMPLEMENTING_STATUSES = new Set(['in_progress', 'verify_done', 'completed']);

/**
 * Narrow the workflow tabs to the ones that can hold content for this task.
 *
 * The Q&A tab appears only when a question actually exists (agents ask rarely,
 * so a permanently-empty tab is noise), and it is deliberately EXEMPT from the
 * workflow-disabled narrowing: the intake quality gate pauses a task on
 * question.md BEFORE any agent runs, so a workflow-disabled task can still be
 * awaiting an answer. Folding it into the verify-only filter removed the tab
 * entirely and left that question unanswerable from the UI.
 *
 * The workflow-disabled narrowing keeps any tab whose file already exists: the
 * rule is about tabs a disabled task will never FILL, not about hiding what it
 * already produced before being disabled.
 *
 * @param allTabs - Every tab defined for the workflow mode. / モードの全タブ
 * @param options - Narrowing inputs. / 絞り込み条件
 * @returns The tabs to render, in their original order. / 表示するタブ
 */
export function selectWorkflowTabs<T extends WorkflowTabLike>(
  allTabs: T[],
  {
    workflowDisabled,
    hasPendingQuestion,
    tabHasContent,
    effectiveStatus,
    changedFileCount = 0,
    implementerRan,
    hasConflictWork = false,
  }: WorkflowTabSelectionOptions,
): T[] {
  return allTabs.filter((t) => {
    // One rule for every mode, disabled tasks included: they implement too. A
    // task sent back to an earlier status still shows what was done, even with no
    // change on its own branch (a conflict resolution pushes to another PR).
    if (t.id === 'implement') {
      return (
        implementerRan === true ||
        hasConflictWork ||
        IMPLEMENTING_STATUSES.has(effectiveStatus ?? '') ||
        changedFileCount > 0
      );
    }
    if (t.id === 'question') return hasPendingQuestion;
    // Only report tasks have a body: no tab without one, in every mode.
    if (t.id === 'report') return tabHasContent?.report === true;
    if (!workflowDisabled) return true;
    // Disabled ⇒ verify is the only tab a FUTURE run will fill. But a task can
    // be disabled after it already produced research.md / plan.md, and hiding
    // an artifact that exists strands it: the bar loses its tabs and the panel
    // falls back to an empty verify, which reads as the view breaking. Keep
    // anything with content.
    return t.id === 'verify' || tabHasContent?.[t.id] === true;
  });
}
