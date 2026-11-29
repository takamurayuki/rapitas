/**
 * StatusSource
 *
 * The reads ラピ's status answers are built from, as one injectable interface.
 * The real one (`status-prisma-source.ts`) reads the database, the cycle log
 * and the in-memory overlap guard; tests hand in fixed data instead, so the
 * answers can be checked without a database or a log file.
 *
 * Not responsible for composing answers — see `status-answer.ts`.
 */

/** A theme whose auto-run holds slots right now. */
export interface ThemeSlots {
  themeId: number;
  themeName: string;
  /** The head slot. Null when the theme holds none. / 先頭の枠 */
  currentTaskId: number | null;
  /** The second and later slots, oldest first. / 2件目以降の枠 */
  companionTaskIds: number[];
}

/** A task as the status answers show it. */
export interface StatusTask {
  id: number;
  title: string;
  status: string;
  workflowStatus: string | null;
  haltReason: string | null;
  autoRunExcluded: boolean;
  themeId: number | null;
  priority: string | null;
  updatedAt: Date;
}

/** A task as the similarity search sees it. */
export interface SimilarCandidate {
  id: number;
  title: string;
  description: string | null;
  status: string;
  workflowStatus: string | null;
}

/** One WorkflowTransition row, narrowed. */
export interface StatusTransition {
  taskId: number | null;
  cause: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  metadata: string | null;
  createdAt: Date;
}

/** A task the merge gate is waiting on CI for. */
export interface AwaitingCiTask {
  taskId: number;
  title: string;
  since: string;
}

/** A prerequisite that is not finished. */
export interface OpenPrerequisite {
  id: number;
  title: string;
  status: string;
}

/** One line of the cycle log. */
export interface CycleEvent {
  t: string;
  evt: string;
  [field: string]: unknown;
}

/** Which transitions to read. */
export interface TransitionQuery {
  since: Date;
  taskId?: number;
  /** Exact causes. / 完全一致の cause */
  causes?: readonly string[];
  /** Cause prefixes (e.g. `phase_completed:`). / 前方一致の cause */
  causePrefixes?: readonly string[];
}

/** Everything a status answer may read. Every member is injectable. */
export interface StatusSource {
  now(): Date;
  listActiveThemes(): Promise<ThemeSlots[]>;
  getTasks(ids: number[]): Promise<StatusTask[]>;
  listTasksByWorkflowStatus(workflowStatus: string): Promise<StatusTask[]>;
  listTransitions(query: TransitionQuery): Promise<StatusTransition[]>;
  /** question.md's content, or null when the task has none. / question.md の本文 */
  readQuestion(taskId: number): Promise<string | null>;
  listAwaitingCi(themeId: number): Promise<AwaitingCiTask[]>;
  openPrerequisites(taskId: number): Promise<OpenPrerequisite[]>;
  /** Every prerequisite, finished or not. / すべての依存先 */
  listPrerequisites(taskId: number): Promise<OpenPrerequisite[]>;
  /** Whether a queued or running queue item holds the task. / 有効なキュー項目 */
  hasActiveQueueItem(taskId: number): Promise<boolean>;
  /**
   * Cycle-log lines of the given kinds since `since`, or null when the log
   * could not be read — which is not the same as "nothing was logged".
   */
  readCycleEvents(since: Date, evts: readonly string[]): Promise<CycleEvent[] | null>;
  /** Whether the overlap guard holds the task in memory right now. / メモリ上の保留 */
  isOverlapHeld(taskId: number): Promise<boolean>;
  /** Unfinished tasks updated since `since`, for the similarity search. / 類似検索の候補 */
  listOpenTasksSince(since: Date): Promise<SimilarCandidate[]>;
}
