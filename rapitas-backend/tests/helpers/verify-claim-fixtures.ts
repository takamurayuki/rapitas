/**
 * verify-claim-fixtures
 *
 * Builders for the `json:verify-claim` block, the verify.md report and the
 * measured job used by verify-claim.test.
 */
import type { MeasuredJob, MeasuredVerification } from '../../services/workflow/verify-claim';
import { NO_SNAPSHOT_NOTE } from '../../services/workflow/verify-claim-criteria';

export const SHA = 'a1b2c3d4e5f6';
export const RUN = 'run-1542';

export const claimBlock = (over: Record<string, unknown> = {}) =>
  '```json:verify-claim\n' +
  JSON.stringify({
    version: 1,
    overall: 'success',
    runId: RUN,
    sha: SHA,
    tests: { ran: true, failed: 0, passed: 42 },
    ...over,
  }) +
  '\n```';

export const HONEST_PROSE = [
  '| RED 確認 | 修正を外すと 10件中9件が失敗 | 想定どおり |',
  '| 初回実行 | exit 1 | 原因を直して再実行 |',
  '| ❌ 環境に拒否され別経路で実行 | 代替手段で完了 | |',
].join('\n');

export const report = (block: string, prose = HONEST_PROSE) => `# 検証レポート

## 検証結果サマリ
✅ 検証成功。全テスト通過。

## 変更ファイル
| ファイル | 種別 | 変更内容 |
| --- | --- | --- |
| a.ts | 変更 | 修正 |

## テスト結果
| カテゴリ | 結果 | 備考 |
| --- | --- | --- |
${prose}

${block}

## チェックリスト
- ✅ 実装

## 未解決の懸念
なし
`;

export const job = (over: Partial<MeasuredJob> = {}): MeasuredVerification => ({
  job: {
    status: 'completed',
    ok: true,
    unverifiable: false,
    revision: SHA,
    checks: [{ name: 'test', ran: true, ok: true, errorCount: 0, passedCount: 42 }],
    ...over,
  },
});

/** One `criteria` row of a claim. / 完了条件1件分の申告行 */
export const criterion = (index: number, status = 'met', evidence = 'テストで確認') => ({
  index,
  status,
  evidence,
});

/** Accepted verdict of a job with no criteria snapshot: the skipped count check is recorded. */
export const ACCEPTED_WITHOUT_SNAPSHOT = { kind: 'accepted' as const, note: NO_SNAPSHOT_NOTE };
