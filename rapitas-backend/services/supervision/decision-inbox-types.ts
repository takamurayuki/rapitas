/**
 * Decision inbox types
 *
 * Shared shapes and constants for the human-decision inbox: the four kinds of
 * decision only a person can make, and the narrow store interfaces the
 * collectors and the exclusion logic go through. Not responsible for querying
 * or excluding anything.
 */
import type { PrDecisionSnapshot } from '../workflow/auto-run/open-pr-files-cache-decision';
import type { PrApprovalKey } from './decision-inbox-pr-approval';

/** The four decisions rapitas leaves to a person. / 人に残す判断の種類 */
export const DECISION_KINDS = [
  'protectedPathPr',
  'specDecision',
  'securitySpec',
  'budgetHalt',
] as const;

export type DecisionKind = (typeof DECISION_KINDS)[number];

/** One entry in the inbox. / 受付箱の項目 */
export interface DecisionItem {
  taskId: number;
  kind: DecisionKind;
  /** What is being asked: the question summary, or the PR's protected files. / 要点 */
  summary: string;
  /** `key` of the recommended option; '' when there is none. / 推奨案 */
  recommended: string;
  /** Why it is recommended; '' when there is none. / 推奨理由 */
  recommendedReason: string;
  /** `protectedPathPr` only: what an in-app approval is bound to. / 承認対象 */
  pr?: DecisionPrRef;
}

/** The PR a person is asked to approve, as it was when the inbox read it. */
export interface DecisionPrRef {
  number: number;
  repository: string;
  headSha: string;
  protectedFiles: string[];
  /** A GitHub CHANGES_REQUESTED stands, so the app cannot approve. / 差し戻し中 */
  changesRequested: boolean;
}

/** The `GET /supervision/decisions` payload. */
export interface DecisionList {
  /** Items in display order, at most {@link MAX_INBOX_ROWS} per kind. */
  items: DecisionItem[];
  /** Every pending decision per kind, independent of the display cap. */
  counts: Record<DecisionKind, number>;
}

/**
 * Everything the inbox found, uncapped: what the sync excludes and releases on.
 * `unknownTaskIds` are tasks whose PR could not be judged this pass — their
 * exclusion is kept rather than released on a lookup failure.
 */
export interface DecisionCollection extends DecisionList {
  unknownTaskIds: Set<number>;
}

/** Most items shown per kind, so a runaway backlog cannot flood the list. */
export const MAX_INBOX_ROWS = 200;

/** `Task.haltReason` written by the iteration budget when the cost cap trips. */
export const BUDGET_COST_HALT_REASON = 'budget_cost_exceeded';

/**
 * Protected paths from .claude/CLAUDE.md. Defined here rather than imported
 * from automated-verifier.ts: that regex is not exported, lives inside a
 * protected directory, and treats `phase-critic` differently from CLAUDE.md.
 */
export const PROTECTED_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)services\/agents\/verification\//,
  /(^|\/)services\/workflow\/(completion-gate|phase-output-validator|verify-self-repair|phase-critic)[^/]*$/,
  /^\.github\/workflows\//,
  /^\.husky\//,
  /^scripts\/(pre-commit-check|auto-fix-commit|primary-guard-hook)[^/]*$/,
];

/**
 * Words that make an intake question a security-spec question: exposing
 * something publicly, or authentication. Fixed in one place so tests pin it.
 */
export const SECURITY_SPEC_KEYWORDS = /認証|外部公開|公開|auth|oauth|token|public/i;

/** An open PR tied to a task, through `linkedTaskId` or the `Task.githubPrId` fallback. */
export interface PrCandidate {
  taskId: number;
  integrationId: number;
  prNumber: number;
  /** `owner/repo` of the integration, passed to gh as `--repo`; null when unknown. */
  repository: string | null;
  /** Directory gh runs in; null when no checkout is known. */
  cwd: string | null;
}

/** A PR's state as GitHub reports it now. */
export type PrDecisionState = PrDecisionSnapshot;

/** Reads a PR's current state. Throws when the lookup fails or the PR cannot be identified. */
export type PrStateFetcher = (pr: PrCandidate) => Promise<PrDecisionState>;

/** Read side of the inbox: what the collectors need from the database. */
export interface InboxStore {
  /** Unfinished top-level tasks halted by the cost cap (collector re-checks the reason). */
  findHaltedTasks(): Promise<Array<{ id: number; title: string; haltReason: string | null }>>;
  /** Unfinished tasks whose title starts with `[Security]` (collector re-checks). */
  findSecurityTitledTasks(): Promise<Array<{ id: number; title: string }>>;
  /** Tasks waiting on an answer, with their question body. */
  findAwaitingQuestions(): Promise<Array<{ taskId: number; title: string; content: string }>>;
  /** Open PRs tied to an unfinished task. */
  findOpenPrCandidates(): Promise<PrCandidate[]>;
  /** Whether a person approved this PR head in the app (task 1742). */
  hasAppApproval(key: PrApprovalKey): Promise<boolean>;
  /**
   * Whether plan auto-approve stands in for the person (2026-12-05). Omitted =
   * never, so a store that cannot tell keeps the PR waiting.
   */
  autoApprovesPlan?(taskId: number): Promise<boolean>;
  /**
   * DB counts of the records the collectors classified (task 1537 verify, F4/F5):
   * the count is taken over the classified ids, so a DB filter that differs from
   * the in-code rule (SQLite's case-insensitive LIKE) can never inflate it.
   */
  countTasksById(ids: number[]): Promise<number>;
  /**
   * 分類済み質問ファイルのDB count。taskIdは項目ごとに渡し、同じファイルから
   * 複数の質問が掲載される場合はその掲載数をDB件数に反映する。
   */
  countQuestionItems(taskIds: number[]): Promise<number>;
  /** DB count of these open PR rows, by `(integrationId, prNumber)`. */
  countOpenPrs(prs: Array<{ integrationId: number; prNumber: number }>): Promise<number>;
}

/** Write side: the exclusion flag and the record of who set it, each written atomically. */
export interface ExclusionStore {
  /**
   * Sets `autoRunExcluded` only if it is currently false and records the
   * inbox's mark in the same transaction. True when this call set it.
   */
  exclude(taskId: number, kinds: DecisionKind[]): Promise<boolean>;
  /**
   * Clears `autoRunExcluded` only when the inbox still owns it (latest mark is
   * its exclusion, nothing released or invalidated it since, flag is true),
   * recording the release in the same transaction. True when this call cleared it.
   */
  releaseIfOwned(taskId: number, reason: string, expectedPrMaterial?: string): Promise<boolean>;
  /**
   * Right before a release: re-read the task's PR material, then judge its open
   * PRs on GitHub. Returns the material when no PR waits on a person, null when
   * one does or could not be judged. The release then refuses if the material
   * moved (task 1537 verify, F1). Optional: in-memory stores skip it.
   */
  confirmReleasable?(taskId: number, fetchState: PrStateFetcher): Promise<string | null>;
  /** Tasks whose latest inbox mark is a live exclusion. */
  listOwnedTaskIds(): Promise<number[]>;
}
