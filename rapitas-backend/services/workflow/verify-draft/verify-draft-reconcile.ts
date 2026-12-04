/**
 * verify-draft-reconcile
 *
 * Parses the verifier's `json:verify-criteria` block and compares each
 * judgement with the machine result. It never rewrites a judgement; a
 * disagreement only yields a reject reason that names the machine result.
 */
import { checkState, type DraftSource } from './verify-draft-build';

/** One criterion judgement written by the verifier. / 担当の判断 */
export interface CriterionJudgement {
  index: number;
  status: 'met' | 'unmet' | 'unverifiable';
  evidence?: string;
  checks?: string[];
}

export type ParsedCriteria =
  | { kind: 'none' }
  | { kind: 'malformed'; code: 'criteria-block-malformed' | 'criteria-index-invalid' }
  | { kind: 'ok'; criteria: CriterionJudgement[] };

/** A reason to bounce, stated from the machine result. / 差し戻しの理由 */
export interface DraftRejectReason {
  code: 'criteria-machine-failed' | 'criteria-all-met-but-gate-failed';
  message: string;
}

export interface ReconcileResult {
  kind: 'none' | 'agree' | 'disagree';
  rejectReasons: DraftRejectReason[];
  /** Reason codes for the shadow record, including non-rejecting ones. */
  codes: string[];
}

const FENCE = /^```json:verify-criteria[ \t]*\r?\n([\s\S]*?)^```/gm;
const OPEN_FENCE = /^```json:verify-criteria[ \t]*\r?$/gm;
const STATUSES = new Set(['met', 'unmet', 'unverifiable']);

/**
 * Parse the criteria block of a verify.md.
 *
 * @param markdown - verify.md body. / verify.md 本文
 * @returns none when absent; malformed when unreadable; otherwise the judgements. / 解析結果
 */
export function parseVerifyCriteria(markdown: string): ParsedCriteria {
  const blocks = [...markdown.matchAll(FENCE)];
  const openings = [...markdown.matchAll(OPEN_FENCE)].length;
  if (openings === 0) return { kind: 'none' };
  // 判断の読み捨てを防ぐ。複数・未閉鎖ブロックは観測理由に残す。
  if (openings !== 1 || blocks.length !== 1)
    return { kind: 'malformed', code: 'criteria-block-malformed' };
  let data: unknown;
  try {
    data = JSON.parse(blocks[0][1]);
  } catch {
    return { kind: 'malformed', code: 'criteria-block-malformed' };
  }
  const body = data as { version?: unknown; criteria?: unknown } | null;
  if (body?.version !== 1) return { kind: 'malformed', code: 'criteria-block-malformed' };
  const list = body.criteria;
  if (!Array.isArray(list)) return { kind: 'malformed', code: 'criteria-block-malformed' };
  const out: CriterionJudgement[] = [];
  const seen = new Set<number>();
  for (const raw of list) {
    const r = raw as Partial<CriterionJudgement> | null;
    const index = r?.index;
    if (
      !r ||
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 1 ||
      seen.has(index)
    ) {
      return { kind: 'malformed', code: 'criteria-index-invalid' };
    }
    if (typeof r.status !== 'string' || !STATUSES.has(r.status)) {
      return { kind: 'malformed', code: 'criteria-block-malformed' };
    }
    seen.add(index);
    out.push({
      index,
      status: r.status,
      evidence: typeof r.evidence === 'string' ? r.evidence : undefined,
      checks: Array.isArray(r.checks) ? r.checks.filter((c) => typeof c === 'string') : undefined,
    });
  }
  if (out.some((_, i) => !seen.has(i + 1)))
    return { kind: 'malformed', code: 'criteria-index-invalid' };
  return { kind: 'ok', criteria: out };
}

/**
 * Compare the verifier's judgements with the machine result.
 *
 * @param parsed - Parsed criteria block. / 解析済みの判断
 * @param source - Machine-measured input. / 実測
 * @returns Verdict with reject reasons; judgements are left untouched. / 照合結果
 */
export function reconcileCriteria(parsed: ParsedCriteria, source: DraftSource): ReconcileResult {
  if (parsed.kind === 'none') return { kind: 'none', rejectReasons: [], codes: [] };
  // A broken block is recorded but never bounces: a misread must not cost a round.
  if (parsed.kind === 'malformed') return { kind: 'none', rejectReasons: [], codes: [parsed.code] };
  const failed = new Set(
    source.checks.filter((c) => checkState(c) === 'failed').map((c) => c.name),
  );
  const rejectReasons: DraftRejectReason[] = [];
  for (const c of parsed.criteria) {
    if (c.status !== 'met' || !c.checks) continue;
    const hit = c.checks.filter((n) => failed.has(n));
    if (hit.length > 0) {
      rejectReasons.push({
        code: 'criteria-machine-failed',
        message: `完了条件 ${c.index} は met と判断されているが、機械の結果では ${hit.join(', ')} が失敗している（機械の結果を正とする）`,
      });
    }
  }
  const missingChecks = parsed.criteria.some((c) => !c.checks || c.checks.length === 0);
  if (
    rejectReasons.length === 0 &&
    missingChecks &&
    failed.size > 0 &&
    parsed.criteria.length > 0 &&
    parsed.criteria.every((c) => c.status === 'met')
  ) {
    rejectReasons.push({
      code: 'criteria-all-met-but-gate-failed',
      message: `全ての完了条件が met と判断されているが、機械の結果では ${[...failed].join(', ')} が失敗している（機械の結果を正とする）`,
    });
  }
  return {
    kind: rejectReasons.length > 0 ? 'disagree' : 'agree',
    rejectReasons,
    codes: rejectReasons.map((r) => r.code),
  };
}
