/**
 * task.types
 *
 * Type definitions for tasks, time tracking, comments, task templates, and weekly reports.
 * Priority/status enums and display constants are co-located here as they are intrinsic to tasks.
 */

import type { Theme, Project, Milestone } from './project.types';
import type { TaskLabel } from './label.types';
import type { WorkflowStatus, WorkflowMode } from './workflow.types';
import type { DeveloperModeConfig, TaskAnalysisConfig, AgentExecutionConfig } from './agent.types';
import type { Priority, Status } from './common.types';

export type { Priority, Status } from './common.types';

export const priorityColors = {
  low: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300',
  medium: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-800 dark:text-indigo-300',
  high: 'bg-orange-100 text-orange-700 dark:bg-orange-800 dark:text-orange-300',
  urgent: 'bg-red-100 text-red-700 dark:bg-red-800 dark:text-red-300',
};

// NOTE: Values are i18n keys into the `task` namespace (e.g. t('priorityLow')),
// not display strings — resolve via useTranslations('task') at render time.
// Reuses the existing task.priorityLow/Medium/High/Urgent keys.
export const priorityLabelKeys = {
  low: 'priorityLow',
  medium: 'priorityMedium',
  high: 'priorityHigh',
  urgent: 'priorityUrgent',
};

export type TimeEntry = {
  id: number;
  taskId: number;
  duration: number;
  breakDuration?: number | null;
  note?: string | null;
  startedAt: string;
  endedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type LinkedCommentSummary = {
  id: number;
  content: string;
  taskId: number;
  createdAt: string;
};

export type CommentLink = {
  id: number;
  fromCommentId: number;
  toCommentId: number;
  label?: string | null;
  fromComment?: LinkedCommentSummary;
  toComment?: LinkedCommentSummary;
  createdAt: string;
};

export type Comment = {
  id: number;
  taskId: number;
  content: string;
  parentId?: number | null;
  replies?: Comment[];
  // Link relations
  linksFrom?: CommentLink[];
  linksTo?: CommentLink[];
  createdAt: string;
  updatedAt: string;
};

export type CommentSearchResult = {
  id: number;
  content: string;
  taskId: number;
  createdAt: string;
  task?: {
    id: number;
    title: string;
  };
};

export type Task = {
  id: number;
  title: string;
  description?: string | null;
  status: Status;
  priority: Priority;
  labels?: string[];
  taskLabels?: TaskLabel[];
  estimatedHours?: number | null;
  actualHours?: number | null;
  dueDate?: string | null;
  subject?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  parentId?: number | null;
  parent?: Task;
  subtasks?: Task[];
  themeId?: number | null;
  theme?: Theme | null;
  projectId?: number | null;
  project?: Project | null;
  milestoneId?: number | null;
  milestone?: Milestone | null;
  timeEntries?: TimeEntry[];
  comments?: Comment[];
  // Task settings
  isDeveloperMode?: boolean;
  isAiTaskAnalysis?: boolean;
  agentGenerated?: boolean;
  agentExecutable?: boolean;
  executionInstructions?: string | null;
  /**
   * Completion criteria the completion gate and jury judge against — a
   * JSON-encoded string array as stored in the DB (Task.acceptanceCriteria).
   * Parse with `parseCriteriaList`.
   */
  acceptanceCriteria?: string | null;
  /**
   * Completion checks only the person can make (companion design 4.1 案1).
   * Same JSON-string-array form; never used by the jury.
   */
  userAcceptanceChecks?: string | null;
  /** Goals and constraints, as JSON-encoded string arrays (Task.goals / Task.constraints). */
  goals?: string | null;
  constraints?: string | null;
  /** What the task deliberately leaves out — JSON string array (#1555). */
  outOfScope?: string | null;
  /** What finishing hands over: 'pr' | 'note' | 'report' | 'decision'; null reads as 'pr' (#1555). */
  deliverable?: string | null;
  /** What must hold before the task starts, in words — JSON string array (#1559). */
  startConditions?: string | null;
  /**
   * The criteria revision GET /tasks/:id serves; PATCH needs it back as
   * expectedCriteriaRevision to change goals, constraints or criteria.
   */
  criteriaRevision?: string;
  developerModeConfig?: DeveloperModeConfig | null;
  taskAnalysisConfig?: TaskAnalysisConfig | null;
  agentExecutionConfig?: AgentExecutionConfig | null;
  workflowStatus?: WorkflowStatus | null;
  workflowMode?: WorkflowMode | null;
  complexityScore?: number | null;
  workflowModeOverride?: boolean | null;
  autoApprovePlan?: boolean;
  /**
   * Per-task off-switch for the multi-phase workflow — see
   * UserSettings.workflowDisabledGlobally for the global equivalent (effective
   * state is the OR of both). Server-locked once status leaves 'todo'.
   */
  workflowDisabled?: boolean | null;
  /**
   * User-set exclusion from auto-run task selection. Unrelated to
   * workflowDisabled — the task still runs its normal workflow phases when
   * executed manually, it is just never auto-picked. Freely toggleable at
   * any status.
   */
  autoRunExcluded?: boolean | null;
  /**
   * True when this exact task is the theme's current auto-run pick right
   * now (batched server-side — see attachAutoRunCardStatus). An agent may
   * not actually be dispatched yet (e.g. an overlap-guard hold); pair with
   * the live execution-state store to tell "next up, still waiting" apart
   * from "actually running".
   */
  autoRunCurrent?: boolean;
  /**
   * True when the task is eligible for auto-run selection and its theme is
   * running, but it isn't the current pick yet — waiting its turn behind
   * other tasks.
   */
  autoRunQueued?: boolean;
  /**
   * True when this task is the current pick but other tasks' agents fill
   * every global slot — it waits its turn instead of starting.
   */
  autoRunWaitingForSlot?: boolean;
  /** PR waits for CI; the theme slot was released (task 1554). */
  autoRunAwaitingCi?: boolean;
  /** Yields its slot so a red-CI repair runs first (task 1554). */
  autoRunPreemptedForCiRepair?: boolean;
  // Recurring task fields
  isRecurring?: boolean;
  recurrenceRule?: string | null;
  recurrenceEndAt?: string | null;
  recurrenceTime?: string | null;
  recurrenceCount?: number;
  lastGeneratedAt?: string | null;
  inheritWorkflowFiles?: boolean;
  sourceTaskId?: number | null;
  sourceTask?: Task | null;
  generatedTasks?: Task[];
  nextOccurrence?: string | null;
  /** When true, the task is protected from deletion (guards against accidental loss). */
  isProtected?: boolean;
  /**
   * Latest `WorkflowTransition.cause` for this task, present only when
   * `status === 'blocked'`. Batched onto the task-list response (see
   * `attachBlockedCauses` on the backend) so list views can show the real
   * blocked reason without an N-request per-card fetch.
   */
  blockedCause?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TaskTemplateData = {
  title?: string;
  description?: string;
  estimatedHours?: number;
  priority?: Priority;
  labels?: string[];
  subtasks?: Array<{
    title: string;
    description?: string;
    estimatedHours?: number;
  }>;
  [key: string]: unknown;
};

export type TaskTemplate = {
  id: number;
  name: string;
  description?: string | null;
  category: string;
  templateData: TaskTemplateData;
  isPublic: boolean;
  useCount: number;
  themeId?: number | null;
  theme?: {
    id: number;
    name: string;
    color: string;
    icon?: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
};

export type WeeklyReport = {
  period: {
    start: string;
    end: string;
  };
  summary: {
    tasksCompleted: number;
    studyHours: number;
    tasksChange: number;
    hoursChange: number;
  };
  dailyData: {
    date: string;
    tasks: number;
    hours: number;
  }[];
  subjectBreakdown: {
    subject: string | null;
    count: number;
  }[];
};

// Gantt Chart Types
export type GanttTask = {
  id: number;
  title: string;
  status: string;
  dueDate?: string | null;
  estimatedHours?: number | null;
  theme?: {
    id: number;
    name: string;
    color: string;
    category?: {
      id: number;
      name: string;
    } | null;
  } | null;
};

export type GanttBarData = {
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  taskId: number;
  title: string;
  status: string;
};

export type GanttData = {
  tasks: GanttTask[];
  metadata: {
    totalTasks: number;
    dateRange: {
      from: string | null;
      to: string | null;
    };
    filters: {
      themeId: number | null;
      categoryId: number | null;
    };
  };
};
