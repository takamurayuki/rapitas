/**
 * ci-repair-round / settle-judge
 *
 * Pure decision of whether an open CI-repair round may be closed because its
 * cause was outside the code (flaky jobs, an expired gate, a GitHub outage):
 * every required check is green on the PR head, and that head is the verified
 * commit or the verified commit with only the base branch merged in (task 1747).
 * Not responsible for reading git / gh / the DB or for writing anything (settle.ts).
 */
import type { PrCheck } from '../auto-merge-checks';

/** Check names of .github/quality-gates.json split by how they gate a merge. */
export interface SettleGates {
  /** Run on every PR: each must be reported and green. */
  required: string[];
  /** Path-filtered: only the reported rows must be green. */
  conditional: string[];
}

/** How the PR head relates to the verified commit (settle-git.ts). */
export type HeadRelation = 'same' | 'merge_only' | 'task_changes' | 'unreadable';

/** Worktree condition: on the PR branch, nothing uncommitted or unpushed. */
export type WorktreeVerdict =
  | { ok: true }
  | { ok: false; reason: 'worktree_dirty' | 'unpushed_changes' | 'worktree_unreadable' };

/** Task columns the eligibility condition reads. */
export interface SettleTaskState {
  status: string;
  workflowStatus: string | null;
  autoRunExcluded: boolean;
  haltReason: string | null;
  workflowDisabled: boolean;
}

/** Everything the decision reads; null always means "could not be read". */
export interface SettleInput {
  task: SettleTaskState | null;
  /** Running agents or non-CI-wait queue items of the task; null when uncountable. */
  activeWork: number | null;
  inRound: boolean | null;
  verifiedHead: string | null;
  /** Reason code of a record after the verified head that changed code or verification. */
  invalidatedBy: string | null;
  prHead: string | null;
  /** PR head read again after the checks, so the checks belong to `prHead`. */
  prHeadAfterChecks: string | null;
  checks: PrCheck[] | null;
  gates: SettleGates | null;
  relation: HeadRelation | null;
  worktree: WorktreeVerdict | null;
}

/** Why the round was closed — stored on the `ci_repair_settled` row. */
export interface SettleEvidence {
  prHead: string;
  verifiedHead: string;
  relation: 'same' | 'merge_only';
  /** `name:bucket` of every required row. */
  required: string[];
  /** `name:bucket` of every reported conditional row. */
  conditional: string[];
}

/** Decision with the first failed condition as `reason`. */
export type SettleDecision =
  | { settle: true; evidence: SettleEvidence }
  | { settle: false; reason: string };

/** Workflow statuses a round may be closed from (operator decision D1-B). */
export const SETTLE_ELIGIBLE_WORKFLOW_STATUSES: readonly string[] = [
  'verify_done',
  'plan_approved',
  'research_done',
  'in_progress',
];

const GREEN_BUCKETS = new Set(['pass', 'skipping']);

/**
 * Parse the gates file into required and conditional names.
 *
 * @param text - Body of quality-gates.json, or null when unreadable / ゲート定義の本文
 * @returns The split names, or null when unparseable or no required check is listed / 読めなければ null
 */
export function parseSettleGates(text: string | null): SettleGates | null {
  if (text == null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const checks = (parsed as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return null;
  const gates: SettleGates = { required: [], conditional: [] };
  for (const entry of checks) {
    const { name, mode } = (entry ?? {}) as { name?: unknown; mode?: unknown };
    if (typeof name !== 'string' || name.trim() === '' || typeof mode !== 'string') return null;
    if (mode === 'required') gates.required.push(name);
    else if (mode === 'conditional') gates.conditional.push(name);
  }
  // No required name would make "every required check passed" vacuously true.
  return gates.required.length > 0 ? gates : null;
}

/**
 * DB-only conditions 1-4 of the plan, so the caller can refuse before any git / gh call.
 *
 * @param i - Decision input; only the DB fields are read / 判定の入力
 * @returns null when the conditions hold, else the reason / 通れば null、外れた理由
 */
export function judgeSettlePrecondition(
  i: Pick<SettleInput, 'task' | 'activeWork' | 'inRound' | 'verifiedHead' | 'invalidatedBy'>,
): string | null {
  const t = i.task;
  if (
    !t ||
    t.status !== 'in-progress' ||
    !SETTLE_ELIGIBLE_WORKFLOW_STATUSES.includes(t.workflowStatus ?? '') ||
    t.autoRunExcluded ||
    t.haltReason ||
    t.workflowDisabled
  ) {
    return 'status_ineligible';
  }
  if (i.activeWork !== 0) return 'agent_active';
  if (i.inRound !== true) return 'not_in_round';
  if (i.invalidatedBy) return `records_invalidated:${i.invalidatedBy}`;
  if (!i.verifiedHead) return 'verified_head_unknown';
  return null;
}

/**
 * Required rows must all be reported and green; reported conditional rows must be green.
 * A name reported twice is judged on every row.
 */
function judgeChecks(
  checks: PrCheck[],
  gates: SettleGates,
): { reason: string } | { required: string[]; conditional: string[] } {
  const required: string[] = [];
  for (const name of gates.required) {
    const rows = checks.filter((c) => c.name === name);
    if (rows.length === 0) return { reason: `required_missing:${name}` };
    const red = rows.find((c) => !GREEN_BUCKETS.has(c.bucket));
    if (red) return { reason: `required_not_green:${name}` };
    required.push(...rows.map((c) => `${name}:${c.bucket}`));
  }
  const conditional: string[] = [];
  for (const name of gates.conditional) {
    const rows = checks.filter((c) => c.name === name);
    if (rows.some((c) => !GREEN_BUCKETS.has(c.bucket))) {
      return { reason: `conditional_not_green:${name}` };
    }
    conditional.push(...rows.map((c) => `${name}:${c.bucket}`));
  }
  return { required, conditional };
}

/**
 * Decide whether the open CI-repair round may be closed. Conditions are
 * evaluated in plan order; the first failure is the reason.
 *
 * @param i - Everything read for the task / タスクについて読んだ値
 * @returns settle with evidence, or the first failed condition / 閉じるか、最初に外れた条件
 */
export function judgeSettle(i: SettleInput): SettleDecision {
  const pre = judgeSettlePrecondition(i);
  if (pre) return { settle: false, reason: pre };
  if (!i.prHead || !i.prHeadAfterChecks) return { settle: false, reason: 'pr_head_unreadable' };
  if (i.prHead !== i.prHeadAfterChecks) return { settle: false, reason: 'head_moved_during_read' };
  if (!i.checks) return { settle: false, reason: 'checks_unreadable' };
  if (!i.gates) return { settle: false, reason: 'gates_unreadable' };
  const checks = judgeChecks(i.checks, i.gates);
  if ('reason' in checks) return { settle: false, reason: checks.reason };
  if (i.relation === 'task_changes') return { settle: false, reason: 'task_changes' };
  if (i.relation !== 'same' && i.relation !== 'merge_only') {
    return { settle: false, reason: 'relation_unreadable' };
  }
  if (!i.worktree) return { settle: false, reason: 'worktree_unreadable' };
  if (!i.worktree.ok) return { settle: false, reason: i.worktree.reason };
  return {
    settle: true,
    evidence: {
      prHead: i.prHead,
      verifiedHead: i.verifiedHead as string,
      relation: i.relation,
      required: checks.required,
      conditional: checks.conditional,
    },
  };
}

/** Parse a stored JSON metadata string; anything else is `{}`. */
export function parseSettleMeta(raw: string | null | undefined): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw ?? '{}');
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A transition row as read for the verified head. */
export interface VerifiedRow {
  cause: string | null;
  createdAt: Date;
  metadata: string | null;
}

/** The verified commit of the round and what, if anything, undid it. */
export interface VerifiedHead {
  head: string | null;
  source: 'published' | 'auto_commit' | null;
  /** Reason code of the first invalidating row after the verified record. */
  invalidatedBy: string | null;
}

const SHA_RE = /^[0-9a-f]{40}$/i;
const sha = (v: unknown): string | null => (typeof v === 'string' && SHA_RE.test(v) ? v : null);

/**
 * Pick the head verified before the newest `ci_repair`: the published head of
 * the newest `verify_passed_awaiting_ci` before it, else the newest
 * `auto_commit_created` hash before it. A row from `invalidating` recorded after
 * that record (a pushed fix, a new verify, a replan) means the code or the
 * verification moved on, so the head no longer stands.
 *
 * @param rows - Transition rows of the task (any order) / タスクの遷移行
 * @param commit - Newest auto-commit log before the repair, if any / 自動コミットの記録
 * @param invalidating - cause → reason code of rows that undo a verification / 無効化する cause
 * @returns The verified head, or nulls when none was recorded / 検証済みの先頭
 */
export function pickVerifiedHead(
  rows: readonly VerifiedRow[],
  commit: { metadata: string | null; createdAt: Date } | null,
  invalidating: ReadonlyMap<string, string>,
): VerifiedHead {
  const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const repair = sorted.find((r) => r.cause === 'ci_repair');
  const none: VerifiedHead = { head: null, source: null, invalidatedBy: null };
  if (!repair) return none;
  const pass = sorted.find(
    (r) => r.cause === 'verify_passed_awaiting_ci' && r.createdAt < repair.createdAt,
  );
  const published = sha(parseSettleMeta(pass?.metadata).publishedHead);
  const hash =
    commit && commit.createdAt < repair.createdAt
      ? sha(parseSettleMeta(commit.metadata).hash)
      : null;
  const picked =
    pass && published
      ? { head: published, source: 'published' as const, at: pass.createdAt }
      : commit && hash
        ? { head: hash, source: 'auto_commit' as const, at: commit.createdAt }
        : null;
  if (!picked) return none;
  const after = sorted
    .filter((r) => r.createdAt > picked.at && invalidating.has(r.cause ?? ''))
    .pop();
  return {
    head: picked.head,
    source: picked.source,
    invalidatedBy: after ? (invalidating.get(after.cause ?? '') ?? null) : null,
  };
}

/** Queue-item priority of a CI-repair admission (ci-repair-admission.ts CI_REPAIR_PRIORITY). */
const CI_REPAIR_PRIORITY = 60;

/** Whether a queue item carries a CI-repair admission. */
export function hasRepairAdmission(result: string | null): boolean {
  return (result ?? '').includes('"ciRepairAdmission"');
}

/**
 * Whether a queued item is the CI-repair dispatch (admission or its priority).
 *
 * @param i - Queue item / キュー項目
 * @returns True for a repair item / 修理の項目なら true
 */
export function isRepairQueueItem(i: { priority: number; result: string | null }): boolean {
  return i.priority === CI_REPAIR_PRIORITY || hasRepairAdmission(i.result);
}

/**
 * Whether a running / waiting item means an agent may still act on the task:
 * anything but the CI wait, or a CI wait that holds a repair admission.
 *
 * @param i - Queue item / キュー項目
 * @returns True when the item is busy / 実行中なら true
 */
export function isBusyQueueItem(i: { currentPhase: string; result: string | null }): boolean {
  return i.currentPhase !== 'ci_wait' || hasRepairAdmission(i.result);
}
