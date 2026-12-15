/**
 * pr-failure-repeat
 *
 * Decides from a task's transition rows whether a missing-PR failure happened
 * again for the same reason, and words that for the person it is raised to.
 * Not responsible for retrying, resetting or sending the notification.
 */
import {
  EXPLICIT_RESUME_CAUSES,
  PR_RETRY_LIGHTWEIGHT_CAUSE,
  type BlockedClassification,
} from './blocked-task-policy';
import { AWAITING_REQUIRED_MERGE_CAUSE } from './awaiting-ci';
import { conflictRecordFrom } from './conflict-resolution/classify';

const NOT_CREATED_CAUSE = 'verify_pr_not_created';
// NOTE: string, not an import — blocked-task-escalation pulls in notification modules.
const ESCALATED_CAUSE = 'blocked_escalated';
const RESUME_CAUSES: readonly string[] = [...EXPLICIT_RESUME_CAUSES, 'blocked_auto_retry'];
const SUCCESS_CAUSES: readonly string[] = [
  'verify_passed',
  'verify_passed_awaiting_ci',
  'verify_no_change_confirmed',
  AWAITING_REQUIRED_MERGE_CAUSE,
];
/** What the writers store when they had no reason at all: not a reason to compare. */
const PLACEHOLDER_REASON = 'PRが作成されませんでした';
const FAILURE_LINE_RE = /error|fail|fatal|rejected|denied|❌/i;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SUMMARY_CHARS = 200;

/** Whether the latest attempt repeated the one before; `unknown` = history unreadable. */
export type PrFailureRepeatVerdict = 'none' | 'repeated' | 'unknown';

/** Judgement of a task's missing-PR history. */
export interface PrFailureRepeat {
  verdict: PrFailureRepeatVerdict;
  /** Notification text, set when repeated. */
  detail?: string;
  /** True when a `blocked_escalated` row follows the latest failure. */
  escalatedSinceFailure: boolean;
}

/** The one read this module needs. */
interface TransitionReader {
  workflowTransition: {
    findMany: (args: {
      where: { taskId: number; cause: { in: string[] } };
      orderBy: Array<{ createdAt: 'asc' } | { id: 'asc' }>;
      select: { cause: true; metadata: true };
    }) => PromiseLike<Array<{ cause: string; metadata: string | null }>>;
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function primaryReason(metadata: Record<string, unknown>): string {
  const found = [metadata.prError, metadata.error, metadata.reason].map(text).find(Boolean);
  return found && found !== PLACEHOLDER_REASON ? found : '';
}

function failureLines(metadata: Record<string, unknown>): string[] {
  return text(metadata.pushOutput)
    .split(/\r?\n/)
    .map((line) => line.replace(ANSI_RE, '').trim())
    .filter((line) => FAILURE_LINE_RE.test(line));
}

// Shas, timings and line numbers vary between runs; codes such as TS6196 do not.
function normalize(value: string): string {
  return value
    .replace(ANSI_RE, '')
    .replace(/\b[0-9a-f]{7,}\b/gi, '#')
    .replace(/(?<![A-Za-z0-9])\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @param metadata - Metadata of a missing-PR row / PR 未作成の行の metadata
 * @returns Comparison key, or null when the row states no reason / 比較キー
 */
export function prFailureKey(metadata: Record<string, unknown>): string | null {
  if (conflictRecordFrom(metadata)) return 'conflict';
  const primary = primaryReason(metadata);
  const lines = [...new Set(failureLines(metadata).map(normalize))].sort();
  if (!primary && lines.length === 0) return null;
  return [normalize(primary), ...lines].join('\n');
}

/**
 * @param metadata - Metadata of the latest failure row / 直近の失敗の metadata
 * @returns Why this is raised to a person, with every conflicted file / 通知に足す文
 */
export function describeRepeat(metadata: Record<string, unknown>): string {
  const record = conflictRecordFrom(metadata);
  const lines = record ? [] : failureLines(metadata);
  const reason = (lines.length > 0 ? lines.join(' / ') : primaryReason(metadata))
    .replace(/\s+/g, ' ')
    .slice(0, SUMMARY_CHARS);
  const files = record ? ` 競合ファイル: ${record.files.map((f) => f.path).join(', ')}` : '';
  return `同じ理由で連続して失敗しました: ${reason}${files}`;
}

function parse(raw: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw ?? '{}');
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Judge the history. Rows with no separator between them are one attempt (the
 * HTTP and CLI writers both record it); a lightweight retry, a resume or an
 * automatic reset starts the next one, and a publication success forgets all.
 *
 * @param db - Client holding the transition rows / 遷移を読むクライアント
 * @param taskId - Task id / タスクID
 * @returns The judgement; `unknown` when the rows cannot be read / 判定
 */
export async function readPrFailureRepeat(
  db: TransitionReader,
  taskId: number,
): Promise<PrFailureRepeat> {
  let rows: Array<{ cause: string; metadata: string | null }>;
  try {
    rows = await db.workflowTransition.findMany({
      where: {
        taskId,
        cause: {
          in: [
            NOT_CREATED_CAUSE,
            PR_RETRY_LIGHTWEIGHT_CAUSE,
            ESCALATED_CAUSE,
            ...RESUME_CAUSES,
            ...SUCCESS_CAUSES,
          ],
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { cause: true, metadata: true },
    });
  } catch {
    return { verdict: 'unknown', escalatedSinceFailure: false };
  }

  let previous = new Set<string>();
  let current = new Set<string>();
  let closed = false;
  let repeated: Record<string, unknown> | null = null;
  let escalatedSinceFailure = false;
  const nextAttempt = () => {
    if (current.size > 0) previous = current;
    current = new Set();
    repeated = null;
    closed = false;
  };

  for (const row of rows) {
    if (row.cause === ESCALATED_CAUSE) {
      escalatedSinceFailure = true;
    } else if (SUCCESS_CAUSES.includes(row.cause)) {
      current = new Set();
      nextAttempt();
      previous = new Set();
    } else if (RESUME_CAUSES.includes(row.cause)) {
      nextAttempt();
    } else {
      const lightweight = row.cause === PR_RETRY_LIGHTWEIGHT_CAUSE;
      if (lightweight || closed) nextAttempt();
      closed = lightweight;
      escalatedSinceFailure = false;
      const metadata = parse(row.metadata);
      const key = prFailureKey(metadata);
      if (key === null) continue;
      current.add(key);
      if (previous.has(key)) repeated = metadata;
    }
  }

  return repeated
    ? { verdict: 'repeated', detail: describeRepeat(repeated), escalatedSinceFailure }
    : { verdict: 'none', escalatedSinceFailure };
}

/** Classifications a repeated PR failure replaces; the others name a stronger stop. */
const REPLACEABLE: readonly BlockedClassification[] = [
  'retryable',
  'retry_cap_exhausted',
  'pr_recovery_exhausted',
];

/**
 * Raise a repeated PR failure as `pr_recovery_exhausted`, with its reason. The
 * notification bypasses the once-per-task gate until one follows the latest failure.
 *
 * @param db - Client holding the transition rows / 遷移を読むクライアント
 * @param p - Task, its classification, failure count and approved releases / 入力
 * @returns Classification, detail and extra arguments for escalateBlockedTask / 通知の内容
 */
export async function escalationForPrRepeat(
  db: TransitionReader,
  p: {
    taskId: number;
    classification: BlockedClassification;
    prNotCreatedCount: number;
    releases: readonly string[];
  },
): Promise<{
  classification: BlockedClassification;
  detail?: string;
  options: [] | [{ repeatable: boolean }];
}> {
  const unchanged = { classification: p.classification, options: [] as [] };
  if (p.prNotCreatedCount === 0 || p.releases.includes('pr_recovery_exhausted')) return unchanged;
  if (!REPLACEABLE.includes(p.classification)) return unchanged;
  const repeat = await readPrFailureRepeat(db, p.taskId);
  if (repeat.verdict !== 'repeated') return unchanged;
  return {
    classification: 'pr_recovery_exhausted',
    detail: repeat.detail,
    options: repeat.escalatedSinceFailure ? [] : [{ repeatable: true }],
  };
}
