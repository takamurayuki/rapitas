/**
 * Tests for phase-output-validator.
 */

import { describe, expect, test } from 'bun:test';
import { validatePlan, validateResearch } from './phase-output-validator';
import { validateVerifyByProse as validateVerify } from './phase-output-validator-legacy-prose';
import { buildRepairFeedbackBlock, mergeRepairFeedback } from './verify-self-repair-feedback';

describe('validatePlan', () => {
  test('rejects empty content', () => {
    const result = validatePlan('');
    expect(result.ok).toBe(false);
    expect(result.severity).toBe(100);
  });

  test('rejects plan missing 設計判断の根拠 (severity bumped to >=80)', () => {
    const planWithoutRationale = `# 実装計画
## タスク概要
foo
## 実装チェックリスト
- [ ] do thing
## 変更予定ファイル
- file.ts
## リスク
- low
## 完了条件
- works`;
    const result = validatePlan(planWithoutRationale);
    expect(result.ok).toBe(false);
    expect(result.missingSections).toContain('設計判断の根拠');
    expect(result.severity).toBeGreaterThanOrEqual(80);
  });

  test('accepts synonym headings — task 551 regression (確定仕様/完了の定義 plan was wrongly archived)', () => {
    // Exact heading vocabulary of the approved-then-destroyed task 551 plan:
    // it answered every critic demand but used 「確定仕様」/「完了の定義」 instead
    // of the template words. Must be reusable (not severity>=80 invalid).
    const task551Style = `# plan — 回顧エージェント
## タスク概要
abc
## 確定仕様(実装者はこの通りに作る)
spec
## 実装チェックリスト
- [ ] step
## リスク評価
- low
## 完了の定義
- done`;
    const result = validatePlan(task551Style);
    expect(result.severity).toBeLessThan(80);
    expect(result.missingSections).not.toContain('設計判断の根拠');
    expect(result.missingSections).not.toContain('完了条件');
  });

  test('accepts well-formed plan with all sections', () => {
    const goodPlan = `# 実装計画
## タスク概要
abc
## 設計判断の根拠
why
## 実装チェックリスト
- [ ] step
## 変更予定ファイル
- a.ts
## リスク
- none
## 完了条件
- pass`;
    const result = validatePlan(goodPlan);
    expect(result.ok).toBe(true);
    expect(result.missingSections).toEqual([]);
  });
});

describe('validateResearch', () => {
  test('detects missing sections', () => {
    const partial = `# 調査
## 影響範囲
foo`;
    const result = validateResearch(partial);
    expect(result.ok).toBe(false);
    expect(result.missingSections.length).toBeGreaterThan(0);
  });

  test('accepts complete research with 類似実装 heading (backward compat)', () => {
    const complete = `# 調査
## 影響範囲
a
## 依存関係
b
## 類似実装
c
## リスク評価
d
## テスト戦略
e`;
    const result = validateResearch(complete);
    expect(result.ok).toBe(true);
  });

  test('accepts complete research with 類似機能 heading (current template)', () => {
    const complete = `# 調査
## 影響範囲分析
a
### 依存関係マップ
b
### 類似機能の有無
c
## リスク評価
d
## テスト戦略
e`;
    const result = validateResearch(complete);
    expect(result.ok).toBe(true);
    expect(result.missingSections).toEqual([]);
  });

  test('accepts research using 重複チェック/統合点 vocabulary (task 551 researcher output)', () => {
    const complete = `# research
## 依存マップ・統合点
a
## 重複チェック
b
## 破壊的変更リスク
c
## テスト戦略
d`;
    const result = validateResearch(complete);
    expect(result.ok).toBe(true);
    expect(result.missingSections).toEqual([]);
  });

  test('reports 類似機能 as the label when both alternatives are missing', () => {
    const missing = `# 調査
## 影響範囲
a
## 依存関係
b
## リスク評価
d
## テスト戦略
e`;
    const result = validateResearch(missing);
    expect(result.ok).toBe(false);
    expect(result.missingSections).toContain('類似機能');
    expect(result.missingSections).not.toContain('類似実装');
  });

  test('returns severity=100 for empty content', () => {
    const result = validateResearch('');
    expect(result.ok).toBe(false);
    expect(result.severity).toBe(100);
  });
});

describe('validateVerify — スコープ外の既存失敗（task 666 実データ由来）', () => {
  // 検証者への指示は「失敗原因が plan.md 記載外のファイルなら、修正せず懸念に
  // 起票し、verify.md に明記した上でスコープ内の変更のみで完了してよい」。
  // 指示どおり書くと必ず「❌ + スコープ内は全通過」の形になる。
  const outOfScope = (extra: string) => `# 検証レポート
## 検証結果サマリ
lint・型チェックはエラー0件。スコープ内は all tests pass。
## テスト結果
| ファイル | 判定 | 件数 | 備考 |
| --- | --- | --- | --- |
| \`services/workflow/risk-detection.test.ts\` | ✅ | 12 / 12 | |
| \`services/workflow/smart-router.test.ts\` | ❌ | 0 / 7 | 本タスクとは無関係な既存失敗 |
## チェックリスト
- ok
${extra}`;

  test('懸念起票を記録していれば、指示どおりの報告を通す', () => {
    const doc = outOfScope(
      '## 未解決の懸念事項\nスコープ外の既存失敗として懸念バックログに起票済み。',
    );
    expect(validateVerify(doc).ok).toBe(true);
  });

  test('起票の記録が無ければ、従来どおり自己矛盾として落とす', () => {
    // 帰属だけを書いて逃げるのを許さない。指示は起票まで求めている。
    const result = validateVerify(outOfScope(''));
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('self-contradicts');
  });

  test('起票を記録していても、帰属の無い ❌ は落とす', () => {
    const doc = `# 検証レポート
## 検証結果サマリ
テストは all tests pass。
## テスト結果
| \`services/workflow/risk-detection.test.ts\` | ❌ | 0 / 7 | 修正が必要 |
## チェックリスト
- ok
## 未解決の懸念事項
懸念バックログに起票済み。`;
    const result = validateVerify(doc);
    expect(result.ok).toBe(false);
    expect(result.summary).toContain('self-contradicts');
  });
});

describe('validateVerify — 失敗でない ❌ / exit 1（実データ由来）', () => {
  const doc = (row: string, extra = '') => `# 検証レポート
## 検証結果サマリ
スコープ内は all tests pass。
## テスト結果
${row}
## チェックリスト
- ok
${extra}`;

  test('「❌ 適用不能」は失敗ではなく、当てはまらないという判定（task 602）', () => {
    // IMEに「解像度」「変換プリセット」の概念が無い、という実現可能性の答え。
    const row =
      '| Random Forest等の分類モデルで履歴学習 | `Cargo.lock` にMLクレート無し | ❌ 適用不能 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('「❌ 対象外（適用不能）」も同様に通す（task 603）', () => {
    const row = '| 段階的ロールバック機能 | ❌ 対象外（適用不能） | 該当なし |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('修正が必要な ❌ は従来どおり落とす', () => {
    const row = '| 認証トークンの失効処理 | ❌ 未実装 | 要修正 |';
    const r = validateVerify(doc(row));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });

  test('exit 0 と exit 1 を併記した行は期待値の仕様記述（task 647）', () => {
    // 「改ざん検知は exit 1 を返すべき」という DoD であって、失敗報告ではない。
    const row = '| 統合DoD | build 後 verify 一致→exit 0、改ざん→exit 1＋資産名 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('exit 1 だけの実行結果は従来どおり落とす', () => {
    const row = '| ビルド | npm run build → exit 1 |';
    const r = validateVerify(doc(row));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });
});

describe('validateVerify — # 付きIDに続く failed は件数ではない（task 718 実データ）', () => {
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
スコープ内は all tests pass。
## テスト結果
62 pass / 0 fail
${row}
## チェックリスト
- ok`;

  test('「session #3156 failed 時刻」を失敗3156件と読まない', () => {
    expect(validateVerify(doc('| session #3156 failed 時刻 | 2026-08-28T00:18:29.658Z |')).ok).toBe(
      true,
    );
  });

  test('# の無い件数表記は従来どおり失敗として捕まえる', () => {
    const r = validateVerify(doc('Tests: 3156 failed, 2 passed'));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });
});

describe('validateVerify — advisory チェックの結果を報告する行の ❌（task 718 実データ）', () => {
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
スコープ内は all tests pass。
## テスト結果
62 pass / 0 fail
${row}
## チェックリスト
- ok`;

  test('「機械判定 acceptance: ❌ 1件」の見出しは検証者の判定ではない', () => {
    expect(
      validateVerify(doc('## 受入基準チェックへの対応（機械判定 acceptance: ❌ 1件）')).ok,
    ).toBe(true);
  });

  test('advisory 語の無い ❌ 判定は従来どおり落とす', () => {
    const r = validateVerify(doc('| 認証トークンの失効処理 | ❌ 未実装 |'));
    expect(r.ok).toBe(false);
  });
});

describe('validateVerify — 撤回された計画項目の ❌（task 710 実データ）', () => {
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
スコープ内は all tests pass。
## テスト結果
62 pass / 0 fail
${row}
## チェックリスト
- ok`;

  test('「❌ 実施せず（監督者訂正により撤回）」は失敗ではない', () => {
    expect(
      validateVerify(
        doc(
          '| `VerifyRepairResult` に `cutoff` を追加 | ❌ 実施せず（監督者訂正により撤回） | 差分0行 |',
        ),
      ).ok,
    ).toBe(true);
  });

  test('「実施せず」だけの ❌ は従来どおり落とす', () => {
    const r = validateVerify(doc('| 失効処理の追加 | ❌ 実施せず | 時間切れ |'));
    expect(r.ok).toBe(false);
  });
});

describe('validateVerify — repair-feedback の自己増幅ループ（task 800 / #798 実データ）', () => {
  // #798: バリデータ判定要約に含まれる文字通りの "(❌)" 引用が repair-feedback
  // ブロックへ転記され、次回スキャンで失敗シグナルとして再検出→再差し戻し→
  // ❌ 引用が増える、という永久ループが報告された。
  const passingBody = `# 検証レポート
## 検証結果サマリ
✅ 検証成功 — 全テスト通過
## テスト結果
bun test: 12 passed, 0 failed
## チェックリスト消化状況
- [x] done`;

  test('バリデータ要約の文字通りの "(❌)" 引用を含む repair-feedback ブロックは通過する', () => {
    // buildRepairFeedbackBlock 自体（実プロダクションコード）で、crossMarkFailure
    // が返す evidence '❌' を reason に埋め込んだ差し戻し文言を生成する。
    const rejectionReason =
      'verify.md self-contradicts: claims all tests pass while body contains failure signals (❌). ' +
      'Verifier likely hallucinated success — re-run with stricter test-honesty prompt.';
    const block = buildRepairFeedbackBlock(rejectionReason, 1, passingBody);
    const merged = mergeRepairFeedback(passingBody, block);

    expect(merged).toContain('failure signals (❌)');
    const result = validateVerify(merged);
    expect(result.ok).toBe(true);
  });

  test('複数回の差し戻し（❌ 引用が積み重なる想定）でも通過し続ける', () => {
    let content = passingBody;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const reason = `verify.md self-contradicts: ... failure signals (❌ | ❌ | ❌). attempt=${attempt}`;
      const block = buildRepairFeedbackBlock(reason, attempt, content);
      content = mergeRepairFeedback(content, block);
      expect(validateVerify(content).ok).toBe(true);
    }
  });
});

describe('validateVerify — スコープ外の未着手項目（task 800 付随観察）', () => {
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
スコープ内は all tests pass。
## テスト結果
${row}
## チェックリスト
- ok`;

  test('「❌ 未着手（スコープ外）」はスコープ外を表す中立語彙として通す', () => {
    const row = '| 付随機能Xの追加 | ❌ 未着手（スコープ外） | 別タスクで対応 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('スコープ外の注記が無い「❌ 未着手」は従来どおり失敗として捕まえる', () => {
    const row = '| 認証トークンの失効処理 | ❌ 未着手 | 要修正 |';
    const r = validateVerify(doc(row));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });
});

describe('validateVerify — 懸念IDを挟んだ起票の記録（task 943 実データ由来）', () => {
  // documentsOutOfScopeEscalation は「懸念」の直後に起票/登録を要求していたため、
  // 「懸念#10172として起票済み」のようにIDが挟まると起票の記録として認識されず、
  // スコープ外帰属があっても自己矛盾として5回連続で差し戻された。
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
対象テストは all tests pass。
## テスト結果
${row}
## チェックリスト
- ok`;

  test('「懸念#12345として起票済み」でも起票の記録として認識し通す', () => {
    const row =
      '| `tests/routes/tasks/task-routes.test.ts` のテスト2件が失敗（懸念#10172として起票済み） | 本タスクとは無関係な既存不具合 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('IDを挟まない従来の「懸念に起票」表記も引き続き通す', () => {
    const row = '| テストが2件失敗 | 本タスクとは無関係な既存不具合。懸念バックログに起票済み。 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('起票の記録も帰属も無ければ従来どおり自己矛盾として落とす', () => {
    const row = '| テストが2件失敗 | 要修正 |';
    const r = validateVerify(doc(row));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });

  // task 1088 (2026-09-25): 「対象外の既存テスト」「環境依存」で帰属した並列実行時
  // だけ落ちる runtime-smoke 系 2 件が、❌ 側の免除語(対象外)と件数側の免除語の
  // 不一致で 2 回連続差し戻された。
  test('「対象外の既存テスト」「環境依存」での帰属も件数側の免除として通す', () => {
    const row =
      '| ローカル test:parallel 全体 | 1106 passed / 2 failed（対象外の既存テスト、単独実行では0 failed。懸念#11550として起票済み） |';
    expect(validateVerify(doc(row)).ok).toBe(true);
    const row2 =
      '| 全体 | 1106 passed / 2 failed（環境依存: 並列時の高負荷で落ちる runtime-smoke。懸念に起票済み） |';
    expect(validateVerify(doc(row2)).ok).toBe(true);
  });
});

describe('validateVerify — 改善前の件数を引用した比較（task 943 実データ由来）', () => {
  // 「タスク本文の『948 passed/1 failed』から改善」のように、着手前の失敗件数を
  // 比較のために引用した行が、現在も失敗しているという主張と誤読され続けた。
  const doc = (row: string) => `# 検証レポート
## 検証結果サマリ
対象テストは all tests pass。
## テスト結果
${row}
## チェックリスト
- ok`;

  test('「Xから改善」で引用された過去の失敗件数は現在の失敗として数えない', () => {
    const row =
      '| 全体テストスイート | ✅ | 969 / 969 | タスク本文の「948 passed/1 failed」から改善 |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('「→…に改善」の矢印表記でも同様に通す', () => {
    const row =
      '| test:parallel | ✅ 完了（969/0失敗。948/1失敗→949/0失敗に改善） | 全体テストスイート |';
    expect(validateVerify(doc(row)).ok).toBe(true);
  });

  test('改善の言及が無い同じ数字は従来どおり失敗として捕まえる', () => {
    const row = '| 全体テストスイート | ⚠️ | 968 / 969 | 948 passed/1 failed |';
    const r = validateVerify(doc(row));
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('self-contradicts');
  });
});
