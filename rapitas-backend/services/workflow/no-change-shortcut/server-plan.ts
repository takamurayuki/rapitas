/**
 * no-change-shortcut/server-plan
 *
 * The zero-change plan.md the server writes for the shortcut (task 2023), so the
 * verifier's existing "no change" proof (planDeclaresNoFile + empty diff) reads
 * the same input as before. Not responsible for saving it (state.ts).
 */

/** @returns plan.md body declaring no file / 変更0件の plan.md */
export function buildServerPlan(): string {
  const declaration = {
    version: 1,
    files: [],
    repositoryChanges: 'none',
    commands: [],
    externalHosts: [],
  };
  return [
    '# 実装計画',
    '',
    '## 変更予定ファイル',
    '',
    'なし（調査の結論: 修正不要。サーバーが作成）',
    '',
    '```json:plan-declaration',
    JSON.stringify(declaration),
    '```',
    '',
  ].join('\n');
}
