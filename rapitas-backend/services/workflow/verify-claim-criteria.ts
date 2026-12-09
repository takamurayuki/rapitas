/**
 * verify-claim-criteria
 *
 * Parses and judges the `criteria` rows of a `json:verify-claim` block against
 * the acceptance criteria the cited job recorded, naming the key that is wrong.
 * Pure: it reads no job and does not decide the report's overall result
 * (verify-claim.ts calls it).
 */
import { createHash } from 'node:crypto';

const STATUSES = ['met', 'unmet', 'unverifiable'];
const ROW_SHAPE = '{"index":1,"status":"met","evidence":"..."}';
// Bounds a reason when a huge index would otherwise list millions of gaps.
const MAX_LISTED_INDEXES = 10;
const MAX_SHOWN_VALUE_CHARS = 40;
// A longer list would be cut by the 120-char evidence quote (verify-repeat-evidence.ts).
const MAX_PLAIN_UNMET_CHARS = 60;

/** Recorded on the verdict so a skipped count check is never silent. */
export const NO_SNAPSHOT_NOTE = '完了条件の記録がないため件数の照合を省略';

export type CriteriaRejectCode = 'criteria-invalid' | 'criteria-unmet';

/** The claim field this module reads; kept raw until the job's criteria are known. */
export interface CriteriaClaimFields {
  criteria?: unknown;
}

/** The job field this module compares against. / 検証時点の完了条件 */
export interface CriteriaSnapshotFields {
  acceptanceCriteria?: string[];
}

export type CriteriaJudgement =
  | { kind: 'rejected'; code: CriteriaRejectCode; message: string }
  | { kind: 'ok'; unmet: number[]; note?: string };

interface Row {
  index: number;
  status: unknown;
  evidence: unknown;
}

function shown(value: unknown): string {
  if (value === undefined) return 'なし';
  return JSON.stringify(value).slice(0, MAX_SHOWN_VALUE_CHARS);
}

function invalid(errors: string[]): CriteriaJudgement {
  return { kind: 'rejected', code: 'criteria-invalid', message: errors.join(' / ') };
}

function readRows(raw: unknown[]): { rows: Row[]; errors: string[] } {
  const rows: Row[] = [];
  const errors: string[] = [];
  raw.forEach((entry, position) => {
    const at = `criteria の${position + 1}行目`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`${at}は ${ROW_SHAPE} の形が必要。いまの値: ${shown(entry)}`);
      return;
    }
    const { index, status, evidence } = entry as Record<string, unknown>;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 1) {
      errors.push(`${at}の index は1以上の整数。いまの値: ${shown(index)}`);
      return;
    }
    rows.push({ index, status, evidence });
  });
  return { rows, errors };
}

function statusErrors(rows: Row[]): string[] {
  return rows
    .filter((r) => typeof r.status !== 'string' || !STATUSES.includes(r.status))
    .map(
      (r) =>
        `criteria[${r.index}].status は met / unmet / unverifiable のどれか。いまの値: ${shown(r.status)}`,
    );
}

function evidenceErrors(rows: Row[]): string[] {
  return rows.flatMap((r) => {
    const key = `criteria[${r.index}].evidence`;
    if (typeof r.evidence !== 'string') return [`${key} は文字列。いまの値: ${shown(r.evidence)}`];
    if (r.status !== 'unverifiable' || r.evidence.trim() !== '') return [];
    return [`${key} は unverifiable の理由が必要。いまの値: ${shown(r.evidence)}`];
  });
}

function duplicateErrors(rows: Row[]): string[] {
  const seen = new Set<number>();
  const duplicated = new Set<number>();
  for (const { index } of rows) (seen.has(index) ? duplicated : seen).add(index);
  return [...duplicated].map((index) => `criteria[${index}].index が重複`);
}

/** Gaps in 1..last, and indexes past it. `last` is the recorded count or the claim's maximum. */
function coverageErrors(rows: Row[], recorded: number | undefined): string[] {
  const present = new Set(rows.map((r) => r.index));
  const last = recorded ?? rows.reduce((max, r) => Math.max(max, r.index), 0);
  const errors: string[] = [];
  // Walks the range without materialising it, and stops at the listing bound.
  for (let i = 1; i <= last && errors.length < MAX_LISTED_INDEXES; i += 1) {
    if (!present.has(i))
      errors.push(`criteria[${i}].index がありません（1 から ${last} まで必要）`);
  }
  const outside = [...present].filter((index) => index > last).slice(0, MAX_LISTED_INDEXES);
  for (const index of outside) {
    errors.push(`criteria[${index}].index は範囲外（完了条件 ${last} 件）`);
  }
  return errors;
}

/**
 * Judge the `criteria` rows of a claim. The first kind of mistake found is
 * returned with every instance of it.
 *
 * @param overall - The claim's overall result. / 申告の全体結果
 * @param raw - The unparsed `criteria` value. / 未解析の criteria
 * @param snapshot - Criteria the job recorded; undefined skips the count check. / ジョブが記録した完了条件
 * @returns The rejection, or the unmet indexes in ascending order. / 差し戻し、または未達の番号
 */
export function judgeCriteria(
  overall: 'success' | 'failure',
  raw: unknown,
  snapshot: readonly string[] | undefined,
): CriteriaJudgement {
  const recorded = Array.isArray(snapshot) ? snapshot.length : undefined;
  // Omitting the key is fine only when there is no recorded criterion to answer.
  const value = raw === undefined && !recorded ? [] : raw;
  if (!Array.isArray(value)) {
    const count = recorded === undefined ? '' : `（完了条件 ${recorded} 件）`;
    return invalid([`criteria は配列が必要です${count}。形: ${ROW_SHAPE}`]);
  }
  const { rows, errors } = readRows(value);
  for (const found of [
    () => errors,
    () => statusErrors(rows),
    () => evidenceErrors(rows),
    () => duplicateErrors(rows),
    () => coverageErrors(rows, recorded),
  ]) {
    const messages = found();
    if (messages.length > 0) return invalid(messages);
  }
  const unmet = rows
    .filter((r) => r.status === 'unmet')
    .map((r) => r.index)
    .sort((a, b) => a - b);
  if (overall === 'success' && unmet.length > 0) {
    const listed = unmet.map((i) => `criteria[${i}].status = unmet`).join('、');
    return {
      kind: 'rejected',
      code: 'criteria-unmet',
      message: `${unmetMarker(unmet)}overall は failure が必要。${listed}`,
    };
  }
  return recorded === undefined
    ? { kind: 'ok', unmet, note: NO_SNAPSHOT_NOTE }
    : { kind: 'ok', unmet };
}

/**
 * judgeCriteria for a parsed claim and the job it cites.
 *
 * @param claim - Parsed claim. / 解析済みの申告
 * @param job - Job the claim cites. / 申告が引くジョブ
 * @returns Same as judgeCriteria. / judgeCriteria と同じ
 */
export function judgeClaimCriteria(
  claim: CriteriaClaimFields & { overall: 'success' | 'failure' },
  job: CriteriaSnapshotFields,
): CriteriaJudgement {
  return judgeCriteria(claim.overall, claim.criteria, job.acceptanceCriteria);
}

/**
 * Evidence token for the repeat detectors, which treat different tokens as
 * different findings. A long list gets a digest of the whole set ahead of it,
 * so truncating the quote cannot make two sets look alike.
 *
 * @param unmet - Unmet indexes, ascending. / 未達の番号（昇順）
 * @returns `unmet-criteria=1,3; `, `unmet-criteria=set-<digits> ...; ` or ''. / 反復検知の印
 */
export function unmetMarker(unmet: readonly number[]): string {
  if (unmet.length === 0) return '';
  const list = unmet.join(',');
  if (list.length <= MAX_PLAIN_UNMET_CHARS) return `unmet-criteria=${list}; `;
  // NOTE: Decimal on purpose: normalizeRepairReason erases hex that looks like a sha.
  const digest = parseInt(createHash('sha256').update(list).digest('hex').slice(0, 12), 16);
  return `unmet-criteria=set-${digest} ${list}; `;
}

/**
 * Keep the reason a check was skipped on an accepted verdict.
 *
 * @param verdict - The reconciliation's verdict. / 照合結果
 * @param note - Reason from judgeCriteria, if any. / 省略の理由
 * @returns The verdict, with the note only when accepted. / 理由を付けた照合結果
 */
export function withNote<T extends { kind: string }>(verdict: T, note: string | undefined): T {
  return verdict.kind === 'accepted' && note ? { ...verdict, note } : verdict;
}
