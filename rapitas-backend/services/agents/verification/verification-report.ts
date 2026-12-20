/**
 * verification-report
 *
 * Renders a VerificationResult as Markdown for verify.md / session error
 * messages. Extracted from automated-verifier.ts (file-size split); contains
 * no verification logic.
 */
import type { VerificationCheck, VerificationResult } from './verification-check-types';

/**
 * The one-line summary of a job's checks.
 *
 * @param checks - Every check of the job / ジョブの全検査
 * @returns `自動検証: name=status / ...` / 要約文
 */
export function formatCheckSummary(checks: VerificationCheck[]): string {
  const summary = checks
    .map((c) =>
      c.unverifiable
        ? `${c.name}=UNVERIFIED`
        : c.notExecuted
          ? `${c.name}=CIで実行`
          : !c.ran
            ? `${c.name}=skip`
            : c.ok
              ? `${c.name}=ok`
              : `${c.name}=NG(${c.errorCount})`,
    )
    .join(' / ');
  return `自動検証: ${summary}`;
}

/**
 * Renders a verification result as a Markdown block for verify.md / reports.
 *
 * @param result - Structured verification result / 検証結果
 * @returns Markdown block / Markdown文字列
 */
export function renderVerificationMarkdown(result: VerificationResult): string {
  const verdict = result.unverifiable
    ? '⚠️ 未検証（ツールを実行できず fail-closed）'
    : result.ok
      ? '✅ 合格'
      : '❌ 失敗（新規エラー検出）';
  const lines = ['## 自動検証結果（lint / 型 / テスト / スコープ）', '', `- 判定: ${verdict}`];
  for (const c of result.checks) {
    const status = c.unverifiable
      ? '⚠️ 未検証（ツール実行不可）'
      : c.notExecuted
        ? // NOTE: No ⚠️ — CI runs these checks; a warning sign was copied into verify.md as an
          // unresolved row and joined bounce reasons (1824, 2026-12-07).
          `➖ CI で実行（${c.details}）`
        : !c.ran
          ? '対象外'
          : c.indeterminate && c.ok
            ? '⚠️ 判定不能（ベースライン比較不可・ブロックせず）'
            : c.ok
              ? '✅ OK'
              : `❌ ${c.errorCount}件`;
    lines.push(`- ${c.name}: ${status}`);
    if (!c.ok && c.details) lines.push('', '```', c.details, '```');
  }
  // Render pre-existing failures separately so they are visually distinct from
  // new failures and the reader can immediately see these are not regressions.
  const testCheck = result.checks.find((c) => c.name === 'test');
  const preExisting = testCheck?.preExistingFailures;
  if (preExisting && preExisting.length > 0) {
    lines.push(
      '',
      '### ⚠️ 既存失敗（本変更とは無関係）',
      '',
      '以下のテストはエージェントの変更以前から失敗しており、本変更とは無関係です。懸念バックログに起票済みです。',
      '',
    );
    for (const f of preExisting) {
      lines.push(`- \`${f}\``);
    }
  }
  // Indeterminate = the baseline comparison itself failed (task 659). Distinct
  // from pre-existing (confirmed old breakage): attribution is simply unknown,
  // so the gate did not block and the concern backlog carries the signal.
  const indeterminate = testCheck?.indeterminateFailures;
  if (indeterminate && indeterminate.length > 0) {
    lines.push(
      '',
      '### ⚠️ 判定不能（ベースライン比較に失敗）',
      '',
      '以下のテストの失敗は merge-base ベースラインとの比較ができず（worktree 作成/セットアップの再試行後も不能）、本変更に起因するか判定できませんでした。ゲートはブロックせず、懸念バックログに起票済みです。',
      '',
    );
    for (const f of indeterminate) {
      lines.push(`- \`${f}\``);
    }
  }
  lines.push('', `対象変更ファイル: ${result.changedFiles.length}件`);
  return lines.join('\n');
}
