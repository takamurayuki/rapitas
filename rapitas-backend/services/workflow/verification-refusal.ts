/**
 * verification-refusal
 *
 * What readers of a self-verification need when a run was refused or never
 * finished: the refusal error, the abnormal-file-count note, the self-check
 * hold text and the verifier's "not measured" result. Pure; no dependencies at
 * runtime, so routes and the self-check can import it cheaply.
 */
import type { VerificationResult } from '../agents/verification/verification-check-types';

/** Above this a file count is called abnormal (same cap as the content snapshot). */
export const ABNORMAL_CHANGED_FILE_COUNT = 500;

const MAX_REASON_CHARS = 600;

/** The measurement was not started; the job is already recorded as failed. */
export class VerificationRefusedError extends Error {
  /**
   * @param message - Why, and how to fix it. / 理由と直し方
   * @param runId - The failed job recording the refusal. / 拒否を記録したジョブ
   * @param changedFileCount - Files that would have been measured. / 変更ファイル数
   */
  constructor(
    message: string,
    readonly runId: string,
    readonly changedFileCount: number | null,
  ) {
    super(message);
    this.name = 'VerificationRefusedError';
  }
}

/**
 * Text saying how many files a run covered.
 *
 * @param count - Recorded count; absent on older records. / 記録された件数
 * @returns The note, or an empty string when unknown. / 注記（不明なら空）
 */
export function changedFileCountNote(count: number | null | undefined): string {
  if (count === null || count === undefined) return '';
  const abnormal =
    count > ABNORMAL_CHANGED_FILE_COUNT
      ? '（異常に多い。develop の取り込みが未コミットでないか確かめる）'
      : '';
  return `変更ファイル数 ${count} 件${abnormal}`;
}

/**
 * The self-check hold reason for a latest job that is not completed.
 *
 * @param job - Status, failure reason and file count. / 状態・失敗理由・件数
 * @returns The reason shown to the implementer and in the question. / 保留理由
 */
export function describeUnfinishedJob(job: {
  status: string;
  error?: string;
  changedFileCount?: number;
}): string {
  const reason = job.error?.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
  return [
    `最新の自己検証が ${job.status} のまま。run-verification を実行して completed を待つ`,
    changedFileCountNote(job.changedFileCount),
    reason ? `理由: ${reason}` : '',
  ]
    .filter(Boolean)
    .join('。');
}

/**
 * The verifier's measurement of a refused run: never a pass.
 *
 * @param reason - Refusal text. / 拒否の理由
 * @returns A failed result with no checks. / 未達の実測
 */
export function refusedMeasurement(reason: string): VerificationResult {
  return {
    ok: false,
    verdict: 'fail',
    summary: `未達（未測定）: ${reason}`,
    changedFiles: [],
    checks: [],
  };
}

/**
 * The GROUND TRUTH block of a refused run.
 *
 * @param language - Prompt language. / 言語
 * @param reason - Refusal text. / 拒否の理由
 * @returns Markdown block. / ブロック
 */
export function refusedGroundTruthBlock(language: 'ja' | 'en', reason: string): string {
  return language === 'ja'
    ? `# 自動検証の実測結果（GROUND TRUTH）\n\n> **総合: ❌ 未達（未測定）。lint/型/テストは1つも実行していません。** verify.md は ❌ 検証失敗 とし、合格を記載しないこと。\n\n理由: ${reason}`
    : `# Automated verification — GROUND TRUTH\n\n> **Overall: ❌ NOT MET (not measured). No lint/type/test check was run.** Mark verify.md ❌ Fail and never report a pass.\n\nReason: ${reason}`;
}
