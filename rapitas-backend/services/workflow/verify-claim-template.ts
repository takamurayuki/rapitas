/**
 * verify-claim-template
 *
 * Builds the prefilled `json:verify-claim` block handed out with a completed
 * self-verification job, so the agent never transcribes runId, sha or counts.
 * Not responsible for judging a claim (verify-claim.ts) or for reading job rows:
 * the caller injects the lookup.
 */
import { createLogger } from '../../config/logger';
import type { VerificationJobRecord } from './verification-job-record';

const log = createLogger('services:workflow:verify-claim-template');

/** A claim with the measured values filled in; blank fields are the agent's. */
export interface ClaimTemplate {
  version: 1;
  overall: '';
  runId: string;
  sha: string;
  tests: { ran: boolean; failed: number; passed: number | null };
  criteria: Array<{ index: number; status: ''; evidence: '' }>;
}

/** Why a job has no template. / ひな形を出せない理由 */
export type ClaimTemplateReason =
  | 'not-completed'
  | 'unverifiable'
  | 'revision-missing'
  | 'criteria-snapshot-missing';

/** Response fields of the status API. / 状態取得APIに載せる項目 */
export type ClaimTemplateFields =
  | { claimTemplate: string }
  | { claimTemplate: null; claimTemplateReason: ClaimTemplateReason };

/**
 * How many `reusedFromRunId` links are followed to find the criteria snapshot.
 *
 * NOTE: A cap against a broken chain, not a normal limit — a visited set already stops a
 * cycle. It was 3 until task 1971 (2026-12-17) reused nine passing runs in a row on
 * unchanged code: the snapshot was out of reach, the template came back null, and the
 * verifier could not write the claim the gate demands.
 */
const MAX_REUSE_HOPS = 50;

/**
 * Fill a claim from one job's measurement.
 *
 * @param record - The job the claim cites / 主張が引くジョブ
 * @param criteria - Criteria the job was measured against, in order / 検証時点の完了条件
 * @returns The template object, keys in their fixed order / ひな形
 */
export function buildClaimTemplate(
  record: Pick<VerificationJobRecord, 'runId' | 'revision' | 'checks'>,
  criteria: readonly string[],
): ClaimTemplate {
  // NOTE: Read exactly as checkVerifyClaim (verify-claim.ts) does, so a pasted
  // template reconciles with its own job.
  const test = record.checks?.find((c) => c.name === 'test');
  return {
    version: 1,
    overall: '',
    runId: record.runId,
    sha: record.revision ?? '',
    tests: {
      ran: test?.ran ?? false,
      failed: test?.errorCount ?? 0,
      passed: test?.passedCount ?? null,
    },
    criteria: criteria.map((_, i) => ({ index: i + 1, status: '', evidence: '' })),
  };
}

/** One-line JSON with a space after each separator. */
function inline(entries: Array<[string, unknown]>): string {
  return `{${entries.map(([k, v]) => `"${k}": ${JSON.stringify(v)}`).join(', ')}}`;
}

/**
 * Render the fenced block an agent pastes into verify.md.
 *
 * @param template - Filled claim / ひな形
 * @returns Block including the `json:verify-claim` fence, LF only / 囲みごとの文字列
 */
export function renderClaimTemplate(template: ClaimTemplate): string {
  const rows = template.criteria.map((c) => `    ${inline(Object.entries(c))}`);
  return [
    '```json:verify-claim',
    '{',
    `  "version": ${template.version},`,
    `  "overall": ${JSON.stringify(template.overall)},`,
    `  "runId": ${JSON.stringify(template.runId)},`,
    `  "sha": ${JSON.stringify(template.sha)},`,
    `  "tests": ${inline(Object.entries(template.tests))},`,
    rows.length > 0 ? `  "criteria": [\n${rows.join(',\n')}\n  ]` : '  "criteria": []',
    '}',
    '```',
  ].join('\n');
}

/**
 * The criteria snapshot of a job, or of the run it recorded: a reused result
 * carries no snapshot of its own, and its fingerprint (which covers the
 * criteria) equals the source's.
 *
 * @param taskId - Task the job belongs to / タスクID
 * @param record - The job to start from / 起点のジョブ
 * @param lookup - Reads another job of the same task / 同じタスクのジョブを引く関数
 * @returns The criteria, or null when no run in reach recorded them / 完了条件。辿れなければ null
 * @throws Whatever `lookup` throws / 参照の失敗はそのまま投げる
 */
export async function findCriteria(
  taskId: number,
  record: VerificationJobRecord,
  lookup: (taskId: number, runId: string) => Promise<VerificationJobRecord | null>,
): Promise<string[] | null> {
  const seen = new Set([record.runId]);
  let current: VerificationJobRecord | null = record;
  for (let hop = 0; current; hop += 1) {
    if (Array.isArray(current.acceptanceCriteria)) return current.acceptanceCriteria;
    const from: string | undefined = current.reusedFromRunId;
    if (!from || seen.has(from) || hop >= MAX_REUSE_HOPS) break;
    seen.add(from);
    current = await lookup(taskId, from);
  }
  return null;
}

/**
 * The template for a job, only when it completed and was confirmed. Never
 * throws: a failed lookup yields no template rather than failing the status read.
 *
 * @param taskId - Task the job belongs to / タスクID
 * @param record - Derived job state / ジョブの状態
 * @param lookup - Reads another job of the same task / 同じタスクのジョブを引く関数
 * @returns Rendered template, or null with the reason / ひな形、または null と理由
 */
export async function resolveClaimTemplate(
  taskId: number,
  record: VerificationJobRecord,
  lookup: (taskId: number, runId: string) => Promise<VerificationJobRecord | null>,
): Promise<ClaimTemplateFields> {
  const none = (claimTemplateReason: ClaimTemplateReason): ClaimTemplateFields => ({
    claimTemplate: null,
    claimTemplateReason,
  });
  if (record.status !== 'completed') return none('not-completed');
  if (record.unverifiable === true) return none('unverifiable');
  if (!record.revision) return none('revision-missing');
  const criteria = await findCriteria(taskId, record, lookup).catch((err: unknown) => {
    log.warn(
      { err, taskId, runId: record.runId },
      '[claim-template] criteria snapshot read failed',
    );
    return null;
  });
  if (!criteria) return none('criteria-snapshot-missing');
  return { claimTemplate: renderClaimTemplate(buildClaimTemplate(record, criteria)) };
}
