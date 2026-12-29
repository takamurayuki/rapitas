/**
 * execution/instruction-workflow-disabled
 *
 * Instructions for a task with the multi-phase workflow turned off: implement,
 * self-verify and save verify.md in one run. It does not judge the report.
 */
import { VERIFY_CLAIM_GUIDANCE_JA } from '../../../../services/workflow/workflow-verify-claim-prompt';

/**
 * Build the single-run instructions, including the claim block procedure the
 * verify-save gate requires.
 *
 * @param taskId - Task ID used in the API examples / タスクID
 * @returns Markdown section / 指示セクション
 */
export function buildWorkflowDisabledSection(taskId: number): string {
  return `\n\n## 必須ワークフロー (ワークフロー無効モード — research.md/plan.md は作りません)

このタスクは**ワークフロー無効モード**です。research.md・plan.md は作成せず、この1回の実行で調査から実装・検証まで完結させてください。

### 手順
1. 必要な調査(関連コード/依存関係の把握)は行いますが、research.md としては保存しません。
2. 実装方針が複数考えられる場合も、計画書(plan.md)は作らず、そのままコードを実装してください。
3. 実装後、**自分でlintとテストを実行**し、変更をコミットしてください。
4. 自己検証を起動します: \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/run-verification\`
5. 応答の \`pollUrl\` を、\`curl -s --max-time 110 "http://127.0.0.1:3001<pollUrl>?waitSeconds=90"\` の1回のコマンドで取得します。サーバーが終わるまで最大90秒待って答えるので、\`status\` が \`running\` ならもう一度同じ GET を呼び、\`completed\` になるまで繰り返します（待ちの合計は最大900秒）。コマンドが時間切れで中断されても POST は送らず、同じ GET を呼んでください。POST は繰り返さないでください。**自己検証の実行中はコードを書き換えないでください。**
6. 最後の GET 応答の \`claimTemplate\` を、verify.md の \`# 検証レポート\` の見出しの後に貼ります（見出しより前に置くと切り落とされます）。\`claimTemplate\` が \`null\` なら \`claimTemplateReason\` を読み、原因を直して自己検証をやり直してください。
7. verify.md を作業ディレクトリの \`.wf-verify.md\` に UTF-8 で書き、以下のAPIで保存してから終了してください:

\`\`\`bash
curl -X PUT http://127.0.0.1:3001/workflow/tasks/${taskId}/files/verify \\
  -H 'Content-Type: text/markdown; charset=utf-8' \\
  --data-binary @.wf-verify.md
\`\`\`

verify.md テンプレート(見出しは省略不可):
\`\`\`markdown
# 検証レポート
（ここに、claimTemplate を貼った json:verify-claim の囲みを1つだけ置く）
## テスト結果: [実行したlint/testコマンドと結果。件数を具体的に]
## チェックリスト: [タスクの要求事項ごとに満たしているかを列挙]
## 検証結果サマリ: [✅合格 / ❌不合格 と、その根拠]
\`\`\`
${VERIFY_CLAIM_GUIDANCE_JA}
⚠️ 実際に実行していないテスト結果を書かないでください(検証の捏造は完了ゲートで検出されブロックされます)。
⚠️ verify.md の保存は敵対的diffレビュー・完了ゲート・PR必須チェックなど既存の安全機構を通過します。通常のワークフローと同じ基準で判定されます。
`;
}
