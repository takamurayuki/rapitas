/**
 * task-mutation.types
 *
 * Input shapes of task creation and update.
 */

/** Input shape for task creation. */
export interface CreateTaskInput {
  title: string;
  description?: string;
  status?: string;
  priority?: string;
  labels?: string;
  labelIds?: number[];
  estimatedHours?: number;
  actualHours?: number;
  dueDate?: string;
  subject?: string;
  parentId?: number;
  projectId?: number;
  milestoneId?: number;
  themeId?: number;
  isDeveloperMode?: boolean;
  isAiTaskAnalysis?: boolean;
  /** Structured spec — stored as JSON-array strings (mirrors `labels`). */
  goals?: string[];
  constraints?: string[];
  acceptanceCriteria?: string[];
  /**
   * Checks only the person can make ("本人が確かめる", design 4.1 案1), kept out
   * of `acceptanceCriteria` so the jury's input stays diff-checkable. Written
   * by ラピ's create and roadmap commit; top-level tasks only.
   */
  userAcceptanceChecks?: string[];
  /** 範囲外 and 成果物 (#1555); see task-spec-requirements. */
  outOfScope?: string[];
  deliverable?: string;
  startConditions?: string[];
  /**
   * An activity record written in the same insert as the task, so the code that
   * filed it can find it again by the record instead of by its text (task 2283).
   * Server-side only: the HTTP body schema does not declare it. Top-level only.
   */
  originRecord?: { action: string; metadata: string; workspaceId?: number };
  /** SearchMiss ID to link on creation — bridges gap resolution flow. */
  searchMissId?: number;
  /**
   * Record that ラピ accompanies this task, written in the same insert as the
   * task (nested create) so one can never exist without the other. Top-level
   * tasks only — ラピ does not create subtasks.
   */
  companion?: { origin: 'task_create' | 'roadmap_commit' };
}

/** Input shape for task updates. */
export interface UpdateTaskInput {
  title?: string;
  description?: string;
  themeId?: number;
  status?: string;
  priority?: string;
  labels?: string;
  labelIds?: number[];
  estimatedHours?: number | null;
  actualHours?: number | null;
  dueDate?: string | null;
  startedAt?: string | null;
  subject?: string;
  projectId?: number;
  milestoneId?: number;
  autoApprovePlan?: boolean;
  goals?: string[];
  constraints?: string[];
  acceptanceCriteria?: string[];
  userAcceptanceChecks?: string[];
  outOfScope?: string[];
  deliverable?: string;
  startConditions?: string[];
  /**
   * Criteria revision the caller's edit was based on (companion design 4.5).
   * Required whenever goals / constraints / acceptanceCriteria are sent
   * (400 criteria_revision_required otherwise); a stale one is refused with
   * 409 criteria_changed_since. Updates without criteria omit it.
   */
  expectedCriteriaRevision?: string;
  isProtected?: boolean;
  autoRunExcluded?: boolean;
}
