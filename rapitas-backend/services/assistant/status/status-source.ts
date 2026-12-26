/**
 * StatusSource
 *
 * The reads ラピ's status answers are built from, plus the one write they make
 * (the record of a status inquiry), as one injectable interface.
 * The real one (`status-prisma-source.ts`) reads the database, the cycle log
 * and the in-memory overlap guard; tests hand in fixed data instead, so the
 * answers can be checked without a database or a log file.
 *
 * Not responsible for composing answers — see `status-answer.ts`.
 */
import type { AwaitingApprovalEntry } from '../../workflow/awaiting-approval-lookup';
import type { ImplementerRun } from '../../workflow/code-change-record/bounce-attribution';

/**
 * Most transitions one read returns. The real source keeps the NEWEST rows
 * when there are more, so a read that comes back this long may be missing
 * older ones and the answer says so (task 1604, verify R4).
 */
export const MAX_TRANSITIONS = 2000;

/**
 * Most waiting tasks a capped read returns, for the reply proposal's
 * candidate list. The real source returns one more than this so the caller
 * can tell "exactly 20" from "more". The status answer asks for all instead
 * (plan R4), so this is not a ceiling on "回答待ちの質問は？".
 */
export const MAX_WAITING_TASKS = 20;

/** Newest log rows of a running execution a status inquiry reads. */
export const STATUS_LOG_ROWS = 40;

/** The execution that is working on a task right now, with its latest output. */
export interface RunningAgent {
  executionId: number;
  /** `AgentSession.mode`, e.g. `workflow-implementer`. */
  role: string | null;
  startedAt: Date | null;
  /** Oldest first, at most {@link STATUS_LOG_ROWS}. */
  chunks: Array<{ text: string; at: Date }>;
}

/** One status conversation between ラピ and a task's agent, as stored. */
export interface StatusInquiryRecord {
  version: 1;
  kind: 'status_inquiry';
  /** `status:<uuid>` — never the `ask:` prefix the daily report counts. */
  key: string;
  taskId: number;
  executionId: number | null;
  role: string | null;
  /** Masked. */
  question: string;
  answeredBy: 'rapi';
  outcome: 'answered' | 'refused' | 'timed_out';
  reason: 'no_running_agent' | 'read_failed' | 'deadline_passed' | null;
  /** Masked, as shown. */
  answerLines: string[];
  askedAt: string;
  finishedAt: string;
}

/** A theme whose auto-run holds slots right now. */
export interface ThemeSlots {
  themeId: number;
  themeName: string;
  /** `ThemeAutoRun.status`: running / paused / stopping (idle themes are not listed). / 状態 */
  status: string;
  /** Tasks the auto-run has finished since it started. / 処理済み件数 */
  processedCount: number;
  /** The last task's error, or null. Unmasked as stored. / 最終エラー */
  lastError: string | null;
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

/** A task whose plan waits for a human. */
export type AwaitingApprovalTask = AwaitingApprovalEntry;

/** Unread notifications other than the daily report. */
export interface UnreadNotices {
  total: number;
  /** Newest first. / 新しい順の件名 */
  titles: string[];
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

/** Everything a status answer may read or record. Every member is injectable. */
export interface StatusSource {
  now(): Date;
  listActiveThemes(): Promise<ThemeSlots[]>;
  getTasks(ids: number[]): Promise<StatusTask[]>;
  /**
   * Unfinished tasks in a workflow status, oldest first: up to
   * {@link MAX_WAITING_TASKS} + 1, or every match with `{ all: true }`. / 該当タスク
   */
  listTasksByWorkflowStatus(
    workflowStatus: string,
    options?: { all?: boolean },
  ): Promise<StatusTask[]>;
  /** The newest {@link MAX_TRANSITIONS} matching rows, returned oldest first. / 遷移 */
  listTransitions(query: TransitionQuery): Promise<StatusTransition[]>;
  /** Implementer runs since `since`, plus the older ones of `taskIds`. / 実装の実行 */
  listImplementerRuns(query: { taskIds: number[]; since: Date }): Promise<ImplementerRun[]>;
  /** question.md's content, or null when the task has none. / question.md の本文 */
  readQuestion(taskId: number): Promise<string | null>;
  listAwaitingCi(themeId: number): Promise<AwaitingCiTask[]>;
  /** Approval waits of every theme, idle ones included; throws when unreadable. / 承認待ち */
  listAwaitingApproval(): Promise<AwaitingApprovalTask[]>;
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
  /** The task's running execution, or null when none runs; reads only. / 実行中の担当 */
  readRunningAgent(taskId: number): Promise<RunningAgent | null>;
  /** Unread notifications, the daily report excluded: all counted, `limit` titles. / 未読の知らせ */
  readUnreadNotices(limit: number): Promise<UnreadNotices>;
  /** The newest daily report's message in the 24h from `dayStart`, or null. / その日の日報 */
  readDailyReport(dayStart: Date): Promise<string | null>;
  /** Store one inquiry; throws when it cannot be written. / 会話の記録 */
  recordStatusInquiry(record: StatusInquiryRecord): Promise<void>;
}
