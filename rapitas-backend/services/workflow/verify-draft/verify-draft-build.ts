/**
 * verify-draft-build
 *
 * Renders the machine-decided part of verify.md (changed-file table, test
 * counts, per-gate results) as a draft for the verifier. It does not judge
 * criteria; the verifier writes those in a `json:verify-criteria` block.
 */
import type { VerificationResult } from '../../agents/verification/verification-check-types';
import type { MeasuredJob } from '../verify-claim';

/** One gate result, the subset of a measured check the draft reads. / 検査1件の結果 */
export interface DraftCheck {
  name: string;
  ran: boolean;
  ok?: boolean;
  errorCount: number;
  passedCount?: number;
  failedCount?: number;
  unverifiable?: boolean;
  notExecuted?: boolean;
  indeterminate?: boolean;
}

/** Common input of the draft, built from the gate result or a self-verification job. / 下書きの入力 */
export interface DraftSource {
  checks: DraftCheck[];
  changedFiles: string[];
  runId?: string | null;
  revision?: string | null;
}

/** Same cap as the stored measurement record (verification-measurement-record). */
export const DRAFT_MAX_FILES = 200;

/** Loose shape of a gate result or job; unknown fields are ignored. */
interface LooseMeasured {
  checks?: DraftCheck[];
  changedFiles?: string[];
  runId?: string;
  revision?: string | null;
}

/**
 * Convert a measured gate result / job into the draft input.
 *
 * @param measured - VerificationResult or MeasuredJob-like value. / 実測
 * @returns Draft input with missing fields defaulted. / 下書きの入力
 */
export function toDraftSource(measured: LooseMeasured): DraftSource {
  return {
    checks: measured.checks ?? [],
    changedFiles: measured.changedFiles ?? [],
    runId: measured.runId ?? null,
    revision: measured.revision ?? null,
  };
}

/**
 * 検証ゲートの実測を共通入力へ変換する。
 * @param measured - ゲートの実測結果
 * @returns 下書きの入力
 */
export function fromVerificationResult(measured: VerificationResult): DraftSource {
  return toDraftSource(measured);
}

/**
 * 自己検証ジョブの実測を共通入力へ変換する。
 * @param measured - ジョブと、取得できた場合の変更パス
 * @returns 下書きの入力
 */
export function fromMeasuredJob(measured: MeasuredJob & { changedFiles?: string[] }): DraftSource {
  return toDraftSource(measured);
}

/** Machine state of a check. / 検査の機械状態 */
export type CheckState = 'passed' | 'failed' | 'unverified' | 'skipped' | 'indeterminate';

/**
 * Classify a check. An omitted `ok` is never read as a pass: a ran check passes
 * only when `ok` is true, or when `ok` is absent and both failure counts are an
 * explicit 0; otherwise its verdict is unknown (`indeterminate`).
 *
 * @param c - Check to classify. / 検査
 * @returns Classified state. / 状態
 */
export function checkState(c: DraftCheck): CheckState {
  if (c.unverifiable) return 'unverified';
  if (c.notExecuted || !c.ran) return 'skipped';
  if (c.indeterminate) return 'indeterminate';
  if (c.ok === false || (c.failedCount ?? 0) > 0 || c.errorCount > 0) return 'failed';
  if (c.ok === true) return 'passed';
  return c.failedCount === 0 && c.errorCount === 0 ? 'passed' : 'indeterminate';
}

const STATE_LABEL: Record<CheckState, string> = {
  passed: '合格',
  failed: '失敗',
  unverified: '未検証',
  skipped: '未実行',
  indeterminate: '合否不明',
};

function cell(s: string): string {
  return s.replace(/\|/g, String.raw`\|`);
}

/**
 * Build the draft markdown handed to the verifier.
 *
 * @param source - Machine-measured input. / 実測の入力
 * @returns Draft markdown including a criteria template. / 下書き本文
 */
export function buildVerifyDraft(source: DraftSource): string {
  const lines: string[] = ['# verify.md 下書き（機械で決まる部分）', ''];
  lines.push(
    '> 以下は自己検証とゲートの実測から前もって埋めた下書きです。表と件数は書き写してよい。完了条件ごとの判断と根拠の確認だけを担当が行う。',
    '',
  );
  lines.push('## 変更ファイル', '');
  if (source.changedFiles.length === 0) {
    lines.push('変更ファイルは 0 件です。', '');
  } else {
    lines.push('| ファイル | 種別 |', '| --- | --- |');
    // 実測はパスのみを持つため、新規・変更・削除を推測しない。
    for (const f of source.changedFiles.slice(0, DRAFT_MAX_FILES))
      lines.push(`| ${cell(f)} | 未計測 |`);
    const rest = source.changedFiles.length - DRAFT_MAX_FILES;
    if (rest > 0) lines.push(`| 他 ${rest} 件 | 未計測 |`);
    lines.push('');
  }
  const test = source.checks.find((c) => c.name === 'test');
  lines.push('## テスト件数', '');
  if (!test || !test.ran) {
    lines.push('テストは実行されていません（0 件ではなく未実行）。', '');
  } else {
    const passed = test.passedCount === undefined ? '未計測' : `${test.passedCount}`;
    const failed = test.failedCount ?? test.errorCount;
    lines.push(`- 通過: ${passed}`, `- 失敗: ${failed}`, '');
  }
  lines.push('## 各ゲートの結果', '', '| 検査 | 結果 |', '| --- | --- |');
  for (const c of source.checks) lines.push(`| ${cell(c.name)} | ${STATE_LABEL[checkState(c)]} |`);
  lines.push('');
  lines.push(
    '## 完了条件の判断（担当が書く）',
    '',
    '全ての受入条件を1つの `criteria` 配列にまとめ、ブロックは文書全体で1個だけ書く。`index` は1始まりで重複・欠番なし。`status` は met / unmet / unverifiable。`checks` は判断が依拠する検査名（任意）。機械の結果とは食い違っても判断は書き換えられず、差し戻しの理由として機械の結果が添えられる。',
    '',
    '```json:verify-criteria',
    '{"version":1,"criteria":[{"index":1,"status":"met","evidence":"根拠","checks":["test"]}]}',
    '```',
    '',
  );
  return lines.join('\n');
}
