/**
 * Growth Ledger Types
 *
 * Shapes shared by the growth-ledger aggregation core and its Prisma shell.
 */

/** A WorkflowTransition row as the grouping core consumes it. */
export interface GrowthTransitionRow {
  taskId: number;
  fromStatus: string | null;
  toStatus: string | null;
  actor: string;
  cause: string | null;
  metadata: string | null;
  createdAt: Date;
}

/** Per-task lifecycle summary distilled from its full transition history. */
export interface TaskEventLite {
  taskId: number;
  /** First real completion (isCompletionTransition) time; null when never completed. */
  completedAt: Date | null;
  /** True when any transition was driven by `actor='user'` (manual intervention). */
  hadUserActor: boolean;
  verifyRepairCount: number;
  ciRepairCount: number;
  /** First `file_saved:research` transition time; null when never saved. */
  researchSavedAt: Date | null;
  /** True when research hit `research_critic_failed` / `research_critic_exhausted`. */
  researchBounced: boolean;
  /** First `file_saved:plan` transition time; null when never saved. */
  planSavedAt: Date | null;
  /** True when plan hit `plan_critic_failed` / `plan_critic_exhausted`. */
  planBounced: boolean;
}

/** Concern lifecycle status decoded from KnowledgeEntry.sourceId. */
export type ConcernStatusLite = 'open' | 'dismissed' | 'resolved' | 'task_created';

/** A concern row as the recurrence metric consumes it. */
export interface ConcernLite {
  /** Normalized location key; null when the concern carries no location. */
  key: string | null;
  status: ConcernStatusLite;
  createdAt: Date;
}

/** A KB entry as the validated-ratio metric consumes it. */
export interface KbLite {
  createdAt: Date;
  validatedAt: Date | null;
}

/** Input bundle for the pure aggregation core. */
export interface GrowthLedgerInput {
  taskEvents: TaskEventLite[];
  concerns: ConcernLite[];
  kbEntries: KbLite[];
}

/** One window of the growth ledger (shape of the /agent-metrics/growth-ledger contract). */
export interface GrowthLedgerWindow {
  /** Inclusive window start (ISO). */
  from: string;
  /** Exclusive window end (ISO). */
  to: string;
  autonomy: { completed: number; autonomous: number; rate: number | null };
  criticFirstPass: {
    research: { total: number; firstPass: number; rate: number | null };
    plan: { total: number; firstPass: number; rate: number | null };
  };
  repairEfficiency: { completedTasks: number; totalRepairs: number; avgPerTask: number | null };
  defectRecurrence: { newConcerns: number; recurring: number; rate: number | null };
  kbQuality: { total: number; validated: number; rate: number | null };
}

export interface GrowthLedger {
  windowDays: number;
  /** Newest window FIRST. */
  windows: GrowthLedgerWindow[];
}
