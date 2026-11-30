/**
 * review-viewpoints/viewpoint-sources
 *
 * Turns rejection transitions and judgment misses into finding drafts, counting
 * each rejection once (task 1586). Pure; reading and writing live in
 * viewpoint-store.ts.
 */
import type { ReviewFinding } from '../../agents/verification/review-findings';
import {
  VERIFY_NON_CONVERGENCE_CAUSE,
  VERIFY_REPAIR_LIFETIME_CAUSE,
} from '../../workflow/blocked-task-policy';
import { stripJuryRepairAppendix } from '../../workflow/jury-repair-reason';
import type { SelfVerifyMissLesson } from '../../workflow/self-verify-miss/miss-summary';
import { bouncePatternId } from '../bounce-reason-classifier';
import { MISS_SETTLE_MS, type ViewpointSource } from './viewpoint-catalog';
import type { ViewpointOrigin } from './viewpoint-classify';

/** A WorkflowTransition row as read. */
export interface TransitionRow {
  id: number;
  taskId: number;
  cause: string;
  metadata: string | null;
  createdAt: Date;
}

/** One finding before classification. */
export interface FindingDraft {
  key: string;
  taskId: number;
  source: ViewpointSource;
  origin: ViewpointOrigin;
  text: string;
  files: string[];
  repro?: string;
  examples: string[];
  reasonKey: string;
  selfVerifyMiss: boolean;
  occurredAt: Date;
}

const REPAIR = 'verify_repair';
const REVIEW_FAILED = 'adversarial_review_failed';
const REPLAN = 'requirement_evidence_replan';
/** Transition causes that carry a rejection. `ci_repair` is mechanical and excluded. */
export const VIEWPOINT_CAUSES: string[] = [
  REPAIR,
  REVIEW_FAILED,
  VERIFY_NON_CONVERGENCE_CAUSE,
  VERIFY_REPAIR_LIFETIME_CAUSE,
  REPLAN,
];

const DIFF_PREFIX = '差分レビュー不合格';
const ACCEPTED_PREFIX = '差分レビュー不合格（人間が指摘を受け入れ）';
const DIFF_PREFIX_RE = /^差分レビュー不合格(?:（[^）]*）)?\s*[:：]?\s*/;
const MAX_PER_ROW = 10;
const MAX_TEXT = 300;
const MAX_FILES = 20;
const MISS_SUMMARY_CHARS = 500;

type Meta = Record<string, unknown>;
interface Row extends TransitionRow {
  meta: Meta;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
const head = (v: string) => v.trim().slice(0, MISS_SUMMARY_CHARS);
const near = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) <= MISS_SETTLE_MS;

/** One line, without HTML comment markers, capped. */
function clean(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

/**
 * Repository paths named in a text.
 *
 * @param texts - Texts to scan / 走査する文
 * @returns Unique forward-slash paths / ファイルパス
 */
export function pathsIn(...texts: string[]): string[] {
  const out = new Set<string>();
  const re =
    /(?:[\w.@-]+\/)+[\w.@-]+\.[A-Za-z0-9]+|[\w@-][\w.@-]*\.(?:tsx?|jsx?|cjs|mjs|rs|dart|prisma|json)\b/g;
  for (const t of texts) {
    for (const m of t.replace(/\\/g, '/').matchAll(re)) out.add(m[0].replace(/^\.\//, ''));
  }
  return [...out].slice(0, MAX_FILES);
}

interface Item {
  text: string;
  files: string[];
  repro?: string;
  examples: string[];
}

/** Findings that decided the review (not refuted, not deferred). */
function decisive(raw: unknown): Item[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Partial<ReviewFinding> | null>)
    .filter((f) => f?.gating === true && f.verification !== 'refuted' && f.deferred !== 'follow_up')
    .map((f) => ({
      text: str(f!.summary),
      files: pathsIn(str(f!.evidence)),
      repro: str(f!.repro) || undefined,
      examples: list(f!.examples).slice(0, 3),
    }));
}

const plain = (text: string, files = pathsIn(text)): Item => ({ text, files, examples: [] });

/** The reasons joined into a diff-review headline, one item each. */
function splitDiffReason(reason: string): Item[] {
  return stripJuryRepairAppendix(reason)
    .replace(DIFF_PREFIX_RE, '')
    .split(' / ')
    .map((t) => plain(t));
}

/** Lines of verify.md marked unmet, without the bare verdict lines. */
function unmetLines(verifyContent: string): string[] {
  return verifyContent
    .split(/\r?\n/)
    .filter((l) => l.includes('❌'))
    .map((l) =>
      l
        .replace(/❌|⚠️|✅/g, ' ')
        .replace(/^\s*(?:[-*#>]+|\d+\.)\s*/, '')
        .replace(/\|/g, ' '),
    )
    .filter((l) => l.replace(/全体判定|検証失敗|一部失敗|[\s:：]/g, '').length >= 5);
}

function itemsOf(row: Row): { origin: ViewpointOrigin; source: ViewpointSource; items: Item[] } {
  const { meta } = row;
  const reason = str(meta.reason);
  const diff = row.cause === REVIEW_FAILED || reason.startsWith(DIFF_PREFIX);
  if (row.cause === REPLAN) {
    const evidence = (meta.evidence ?? {}) as Meta;
    const snapshot = (meta.snapshot ?? {}) as Meta;
    const files = pathsIn(str(evidence.planQuote), str(snapshot.plan));
    return {
      origin: 'requirement',
      source: 'requirement',
      items: reason ? [plain(reason, files)] : [],
    };
  }
  const source: ViewpointSource = diff ? 'diff_review' : 'verify';
  const found = decisive(meta.findings);
  if (row.cause === VERIFY_NON_CONVERGENCE_CAUSE || row.cause === VERIFY_REPAIR_LIFETIME_CAUSE) {
    return {
      origin: source,
      source,
      items: diff ? splitDiffReason(reason) : [plain(reason)],
    };
  }
  if (found.length > 0) return { origin: source, source, items: found };
  if (row.cause === REVIEW_FAILED) {
    const items = list(meta.reasons).flatMap(splitDiffReason);
    return { origin: source, source, items };
  }
  if (diff) return { origin: source, source, items: splitDiffReason(reason) };
  const verifyContent = str(meta.verifyContent);
  const unmet = unmetLines(verifyContent);
  const shared = pathsIn(verifyContent);
  const items = (unmet.length > 0 ? unmet : [reason]).map((t) =>
    plain(t, [...new Set([...pathsIn(t), ...shared])].slice(0, MAX_FILES)),
  );
  return { origin: source, source, items };
}

/** Whether a transition records the rejection whose reason starts with `summary`. */
function records(row: Row, summary: string): boolean {
  if (row.cause === REPLAN) return false;
  if (row.cause !== REVIEW_FAILED) return head(str(row.meta.reason)) === summary;
  const reasons = list(row.meta.reasons);
  if (reasons.length === 0) return false;
  if (row.meta.source === 'review_hold_accept') return head(reasons[0]!) === summary;
  return summary.startsWith(head(`${DIFF_PREFIX}: ${reasons.join(' / ')}`));
}

/**
 * Rows that repeat a rejection another row carries, mapped to the row kept.
 * An accepted hold keeps its review row; every other pair keeps the bounce row
 * (the CLI epilogue path writes both).
 */
function shadowedRows(rows: Row[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const review of rows.filter((r) => r.cause === REVIEW_FAILED)) {
    const accept = review.meta.source === 'review_hold_accept';
    const bounce = rows.find(
      (r) =>
        r.cause === REPAIR &&
        r.taskId === review.taskId &&
        !out.has(r.id) &&
        near(r.createdAt, review.createdAt) &&
        records(review, head(str(r.meta.reason))),
    );
    if (!bounce) continue;
    if (accept) out.set(bounce.id, review.id);
    else out.set(review.id, bounce.id);
  }
  return out;
}

function parseRows(rows: readonly TransitionRow[]): Row[] {
  return rows.flatMap((r) => {
    try {
      const meta = JSON.parse(r.metadata ?? 'null') as unknown;
      return meta && typeof meta === 'object' ? [{ ...r, meta: meta as Meta }] : [];
    } catch {
      return [];
    }
  });
}

function draftsOf(
  base: Omit<FindingDraft, 'key' | 'text' | 'files' | 'repro' | 'examples'>,
  keyPrefix: string,
  items: Item[],
): FindingDraft[] {
  return items
    .map((i) => ({ ...i, text: clean(i.text) }))
    .filter((i) => i.text)
    .slice(0, MAX_PER_ROW)
    .map((i, n) => ({ ...base, ...i, key: `${keyPrefix}|${n}` }));
}

/**
 * Finding drafts of the transitions and misses, one per rejection and finding.
 *
 * @param rows - Rejection transitions / 差し戻しの遷移
 * @param misses - Judgment misses (task 1602) / judgment の見落とし
 * @param now - Current time / 現在時刻
 * @returns Drafts, oldest first / 古い順の下書き
 */
export function extractDrafts(
  rows: readonly TransitionRow[],
  misses: readonly SelfVerifyMissLesson[],
  now: Date,
): FindingDraft[] {
  const parsed = parseRows(rows);
  const shadowed = shadowedRows(parsed);
  const missed = new Set<number>();
  const unmatched: SelfVerifyMissLesson[] = [];
  for (const miss of misses) {
    const at = new Date(miss.createdAt);
    const hits = parsed.filter(
      (r) => r.taskId === miss.taskId && near(r.createdAt, at) && records(r, miss.reasonSummary),
    );
    for (const r of hits) missed.add(shadowed.get(r.id) ?? r.id);
    // The transition follows the miss, so a young miss is not yet "without one".
    if (hits.length === 0 && now.getTime() - at.getTime() >= MISS_SETTLE_MS) unmatched.push(miss);
  }

  const drafts: FindingDraft[] = [];
  for (const row of parsed) {
    if (shadowed.has(row.id)) continue;
    const reason = str(row.meta.reason) || list(row.meta.reasons).join(' / ');
    const settling =
      row.cause === REPAIR &&
      reason.startsWith(ACCEPTED_PREFIX) &&
      now.getTime() - row.createdAt.getTime() < MISS_SETTLE_MS;
    if (settling) continue;
    const { origin, source, items } = itemsOf(row);
    const base = {
      taskId: row.taskId,
      source,
      origin,
      reasonKey: `${row.taskId}|${bouncePatternId(reason)}`,
      selfVerifyMiss: missed.has(row.id),
      occurredAt: row.createdAt,
    };
    drafts.push(...draftsOf(base, `t|${row.id}`, items));
  }
  for (const miss of unmatched) {
    const base = {
      taskId: miss.taskId,
      source: 'miss' as const,
      origin: miss.gate,
      reasonKey: `${miss.taskId}|${bouncePatternId(miss.reasonSummary)}`,
      selfVerifyMiss: true,
      occurredAt: new Date(miss.createdAt),
    };
    const items = splitDiffReason(miss.reasonSummary).map((i) => ({ ...i, files: miss.files }));
    drafts.push(...draftsOf(base, `m|${miss.runId}|${miss.gate}`, items));
  }
  return drafts.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
}
