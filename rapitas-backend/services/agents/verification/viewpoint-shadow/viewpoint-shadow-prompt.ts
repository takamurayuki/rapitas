/**
 * viewpoint-shadow-prompt
 *
 * Builds one seat's instruction (the production review input plus the seat's
 * viewpoint section) and checks the seat's reply: every acceptance criterion
 * and constraint must come back as exactly one well-formed row. Not
 * responsible for calling the model or storing the result.
 */
import {
  EVIDENCE_MAX_CHARS,
  SEAT_VIEWPOINTS,
  SUMMARY_MAX_CHARS,
  type ViewpointRow,
  type ViewpointSeat,
} from './viewpoint-shadow-types';

/**
 * Target ids for the criteria (`AC1..`) then the constraints (`C1..`).
 *
 * @param criteria - Acceptance criteria / 完了条件
 * @param constraints - Task constraints / 制約
 * @returns Ids in order / 並んだ ID
 */
export function expectedTargets(criteria: string[] = [], constraints: string[] = []): string[] {
  return [...criteria.map((_, i) => `AC${i + 1}`), ...constraints.map((_, i) => `C${i + 1}`)];
}

/**
 * The production review prompt with the seat's viewpoint section appended.
 *
 * @param basePrompt - Text the production reviewers received / 本番に渡した本文
 * @param seat - Seat name / 席の名前
 * @param targets - Ids a row must exist for / 行が要る ID
 * @returns Prompt for the seat / 席への指示
 */
export function buildSeatPrompt(
  basePrompt: string,
  seat: ViewpointSeat,
  targets: string[],
): string {
  const v = SEAT_VIEWPOINTS[seat];
  return `${basePrompt}

## この審査での観点（席: ${seat}）
この観点だけを見る: ${v.kinds.join('、')}（${v.focus}）。
完了条件(AC1…)と制約(C1…)の1件ごとに、問題なしか問題ありかを必ず返す。対象: ${targets.join(', ')}

返答は JSON の配列だけ。1行 = 1件:
[{"target":"AC1","verdict":"ok"|"issue","severity":"blocker"|"major"|"minor"|null,"summary":"…","evidence":"…"}]
verdict が ok のとき severity は null、issue のときは blocker/major/minor のどれか。`;
}

/** A checked reply. */
export interface ParsedReply {
  outcome: 'complete' | 'incomplete';
  rows: ViewpointRow[];
  reason: string | null;
}

const SEVERITIES = new Set(['blocker', 'major', 'minor']);

function rowOf(raw: unknown): ViewpointRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const { verdict } = o;
  // A missing severity on an ok row reads as null.
  const severity = o.severity === undefined ? null : o.severity;
  if (typeof o.target !== 'string') return null;
  if (verdict === 'ok' && severity !== null) return null;
  if (verdict === 'issue' && !(typeof severity === 'string' && SEVERITIES.has(severity))) {
    return null;
  }
  if (verdict !== 'ok' && verdict !== 'issue') return null;
  return {
    target: o.target,
    verdict,
    severity: verdict === 'ok' ? null : (severity as ViewpointRow['severity']),
    summary: String(o.summary ?? '').slice(0, SUMMARY_MAX_CHARS),
    evidence: String(o.evidence ?? '').slice(0, EVIDENCE_MAX_CHARS),
  };
}

/**
 * Parse a seat's reply and check it covers every target exactly once.
 *
 * @param text - Raw reply / 返答の本文
 * @param targets - Required ids / 必要な ID
 * @returns `complete`, or `incomplete` with the reason / 完全か不完全か
 */
export function parseSeatReply(text: string, targets: string[]): ParsedReply {
  const incomplete = (reason: string, rows: ViewpointRow[] = []): ParsedReply => ({
    outcome: 'incomplete',
    rows,
    reason,
  });
  const body = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return incomplete('unparsable');
  }
  if (!Array.isArray(parsed)) return incomplete('not-an-array');
  const rows: ViewpointRow[] = [];
  for (const item of parsed) {
    const row = rowOf(item);
    if (!row) return incomplete('invalid-row');
    rows.push(row);
  }
  const seen = new Set(rows.map((r) => r.target));
  const exact =
    rows.length === targets.length &&
    seen.size === rows.length &&
    targets.every((t) => seen.has(t));
  return exact ? { outcome: 'complete', rows, reason: null } : incomplete('rows-mismatch', rows);
}
