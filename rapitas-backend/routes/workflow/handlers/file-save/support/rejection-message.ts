/**
 * Save rejection wording
 *
 * The message a refused workflow-file save returns to the saving agent.
 * Not responsible for deciding whether the save is refused (../guards.ts).
 */

/**
 * Build the refusal message, naming the critic's issues when a bounce caused it.
 *
 * @param fileType - Refused file type / 拒否したファイル種別
 * @param status - Status the guard evaluated / 判定時のステータス
 * @param allowed - File types allowed in that status / 許可される種別
 * @param bounce - Recent critic bounce, if any / 直前の批評ゲート差し戻し
 * @returns The message / メッセージ
 */
export function rejectionMessage(
  fileType: string,
  status: string,
  allowed: ReadonlySet<string>,
  bounce: { phase: string; reasons: string[] } | null,
): string {
  if (bounce) {
    const issues = bounce.reasons.length
      ? `\n\n【批評ゲートの指摘（すべて対応すること）】\n${bounce.reasons.map((r) => `- ${r}`).join('\n')}`
      : '';
    return (
      `${fileType}.md は保存できません。直前の ${bounce.phase}.md が自動品質レビュー（批評ゲート）で不合格となり、` +
      `ワークフローが ${bounce.phase} フェーズへ巻き戻されたためです（これはバグではなく想定内の自己修復動作です）。` +
      `\n\n次に取るべき行動: 下記の指摘に対応した ${bounce.phase}.md を作成し、${bounce.phase} として保存し直してください。` +
      `同じ内容の再提出はブロックされます。${issues}`
    );
  }
  return (
    `Invalid workflow transition: status "${status}" cannot accept "${fileType}.md". ` +
    `Allowed file types in this phase: [${Array.from(allowed).join(', ') || 'none'}]. ` +
    `Reset the task or wait for the correct phase before saving.`
  );
}
