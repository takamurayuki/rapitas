# verify.md の文言判定を削除する条件と手順

verify.md の合否は、`json:verify-claim` の申告と自己検証ジョブの実測の照合で決まります。申告が無い、または読めない verify.md は差し戻されます。

本文の言葉（不合格の印、`exit 1`、「失敗」など）から合否を推測する「文言判定」は、移行の保険として一部にだけ残っています。この文書は、残っている場所と、削除してよい条件、削除の手順をまとめたものです。コードと食い違った場合はコードが正です。

## 文言判定が残っている場所

```mermaid
flowchart TD
  S["verify.md の保存"] --> V["validateVerify（申告と実測の照合）"]
  V -->|申告なし・読めない| R["差し戻し"]
  V -->|テスト未実行の成功申告| Z["差分0件の競合解消の例外"]
  Z --> P["validateVerifyByProse（文言判定）"]
  L["合格後に届いた verify.md"] -->|申告なし・読めない| N["不合格の判定語で受付"]
```

| 利用元 | 呼ぶ文言判定 | 削除の対象か |
| --- | --- | --- |
| `zero-diff-pr-verify-claim.ts`（差分0件の競合解消） | `validateVerifyByProse` | 対象（置き換える） |
| `late-fail/admission.ts`（合格後の不合格受付） | `hasNonpassingVerifyVerdict` など | 対象外（残す） |
| 上記以外の保存の判定 | 使わない | - |

## 削除してよい条件

次の2つを両方満たしたときに削除できます。数え始めは、申告の必須化が本番に反映された日の後です。

| 条件 | 数える記録 |
| --- | --- |
| 直近7日の「申告なし・読めない」差し戻しが0件 | `WorkflowTransition.metadata` の `reason` が `verify-claim claim-missing:` または `verify-claim claim-malformed:` で始まる行 |
| 同じ7日に検証の通過が20件以上 | `WorkflowTransition.cause` が `file_saved:verify` の行 |

2つ目の条件は、検証がほとんど走らなかった週の「0件」を達成と数えないためのものです。CLI の後処理だけで通過した検証は数に入らないため、条件は厳しい側にずれます。

差し戻しの件数は、次の SQL で数えます（SQLite では `createdAt` が epoch ミリ秒の整数です）。

```sql
SELECT cause, COUNT(*) FROM WorkflowTransition
WHERE createdAt >= (CAST(strftime('%s','now') AS INTEGER) - 7*86400) * 1000
  AND (metadata LIKE '%"reason":"verify-claim claim-missing:%'
    OR metadata LIKE '%"reason":"verify-claim claim-malformed:%')
GROUP BY cause;
```

`cause` では絞り込みません。差し戻し（`verify_repair`）のほか、打ち切りや保留の行にも同じ `reason` が残るためです。結果が1行も返らなければ0件です。

通過の件数は次の SQL で数えます。

```sql
SELECT COUNT(*) FROM WorkflowTransition
WHERE cause = 'file_saved:verify'
  AND createdAt >= (CAST(strftime('%s','now') AS INTEGER) - 7*86400) * 1000;
```

## 削除の手順

ファイルはすべて `rapitas-backend/services/workflow/` にあります。

1. 差分0件の競合解消の経路を置き換えます。`zero-diff-pr-verify-claim.ts` の `validateVerifyByProse` を、必須の節の確認（`validateSections` と `VERIFY_REQUIRED_SECTIONS`）に替えます。この経路は本文の失敗の判定行を拒まなくなります。`zero-diff-pr-wiring.test.ts` の「失敗の判定行」の行を外す前に、ユーザーの承認を取ってください。
2. `phase-output-validator-legacy-prose.ts` と、それを直接呼ぶテストを削除します。`validateVerifyByProse` を import しているファイルを検索すると一覧になります。`scripts/ci-gate-tests.txt` と `scripts/ci-gate-unlisted-baseline.txt` の該当行も消します。
3. 下の表の削除候補は、import している場所が無いことを検索で確かめてから削除します。
4. `phase-output-validator*` は保護パスです。変更するファイルを計画に宣言してから実施します。

| 区分 | ファイル |
| --- | --- |
| 削除候補 | `phase-output-validator-failure-signals.ts` |
| 削除候補 | `verify-test-counts.ts` |
| 削除候補 | `past-reference-line.ts` |
| 削除候補 | `verify-exit-signal.ts` |
| 削除候補 | `pending-publication-row.ts` |
| 残す（合格後の不合格受付が使う） | `nonpassing-verify-verdict.ts` |
| 残す（同上） | `publication-only-partial.ts` |
| 残す（同上） | `plan-out-of-scope-criteria.ts` |
| 残す（他の利用元がある） | `verify-scan-text.ts` |
| 残す（同上） | `verify-resolved-failure.ts` |

## 関連する注意

下書きの影の実行（`verify-draft/verify-draft-gate.ts`）は、旧判定の結果と比べて一致率を出します。申告の必須化の反映日をまたぐと旧判定の中身が変わるため、反映日の前後の一致率は直接比べないでください。
