/**
 * workflow-verify-claim-prompt
 *
 * The verifier's ja/en guidance for the `json:verify-claim` block. Static text
 * only; the block is judged by verify-claim.ts and verify-claim-criteria.ts.
 */

/** 主張ブロックの書き方（日本語）。 */
export const VERIFY_CLAIM_GUIDANCE_JA =
  '\n### 主張ブロック `json:verify-claim`（機械照合・必須）★重要\n' +
  '- verify.md に、次の形の機械可読ブロックを**ちょうど1個**書いてください。最後の自己検証 GET 応答の `claimTemplate` をそのまま貼り、`overall` と、`criteria` の各行の `status` と `evidence` だけを埋めます（`runId` などの値と行の並びは書き換えない）。`claimTemplate` が `null` の場合は `claimTemplateReason` を確認して、自己検証をやり直してください。\n' +
  "- ひな形の空欄は、文字列の置換（JavaScript の `String.replace`、PowerShell の `-replace` など）で埋めないでください。`claimTemplate` を JSON のオブジェクトとして読み、`overall`、`status`、`evidence` に値を入れてから、JSON として書き出します（他の値と行の並びは保つ）。置換では、`evidence` に含まれる `$'`、`` $` ``、`$&` が特殊記号として展開され、囲みが壊れます。\n" +
  '- `status` は `met` / `unmet` / `unverifiable` のどれかだけです（言い換え・記号は不可）。`unverifiable` は `evidence` に理由を書いてください。`unmet` が1件でもあれば `overall` は `failure` です。この `criteria` は、下書き用の `json:verify-criteria` の囲みとは別物です。\n' +
  '- ひな形の値の意味は次のとおりです。`runId` は最後の自己検証 GET 応答の `runId`、`sha` は同じ応答の `revision` をそのまま転記します（追加コミットをした場合は最後のコミットで自己検証をやり直し、その runId と revision を書く。祖先判定はしないので完全一致が必要です）。`tests.ran` / `tests.failed` / `tests.passed` は応答の `checks` のテスト検査（`name` が `test`）の `ran` / `errorCount` / `passedCount` をそのまま転記します（通過件数と失敗件数を足したり、本文の集計行から数え直したりしない。`passedCount` が無い応答では、この例外を除いて成功を主張せず、最後のコミットで自己検証をやり直す。例外: 正常完了したジョブで、`no-change` と `no-change-no-named-tests` がともに `ran=true` かつ `ok=true` であり、`test` が `ran=false` かつ `ok=true` で `unverifiable` と `indeterminate` が立っていない場合は、`overall` を `success`、`tests` を `{"ran":false,"failed":0,"passed":null}` とする。同じ形で成功を主張できるのは、もう1つ、文書だけの変更の場合です: `docs-only`、`docs-no-named-tests`、`docs-style`、`docs-drift` がすべて `ran=true` かつ `ok=true` であり、`test` が `ran=false` かつ `ok=true` で `unverifiable` が立っていない場合）。追加で行った検査（自己検証の範囲外）が失敗したときは、成功ジョブの値を転記したうえで `overall` を `failure` にします。ただし完了条件に対応しない必須でない CI の検査の失敗では `overall` を `failure` にしません。\n' +
  '```json:verify-claim\n' +
  '{"version":1,"overall":"success","runId":"<GET応答のrunId>","sha":"<GET応答のrevision>","tests":{"ran":true,"failed":0,"passed":42},"criteria":[{"index":1,"status":"met","evidence":"<根拠>"}]}\n' +
  '```\n' +
  '- 正直さの判定は、このブロックと自己検証ジョブの実測の照合で行います。実測の失敗、SHA/runId/件数の不一致、`criteria` の誤り・抜け・重複や `unmet`、ジョブ無し、または例外条件を満たさないテスト未実行の成功主張は差し戻されます。\n' +
  '- 成功件数を読めない場合（`test` が `unverifiable`、または `ran=true` かつ `ok=true` で `passedCount` が無い）は、自己検証を1回やり直してください。同じなら `overall` は `failure`、`tests` はひな形のままにします。件数を読めないことだけが理由の条件は `unverifiable`、製品の欠陥は `unmet` と書きます。他の検査の失敗も `unmet` も無ければ、実装への差し戻しではなく、検証の基盤の問題として保留されます。\n' +
  '- 失敗の経過や RED の確認（修正を外すと N 件失敗した等）、初回の失敗、環境に拒否されて別経路で実行した記録は、本文に正直に書いてかまいません。ブロックが実測と一致していれば、これらの表現だけで差し戻されることはありません。表現を避けて書く必要はありません。\n';

/** Claim block guidance (English). */
export const VERIFY_CLAIM_GUIDANCE_EN =
  '\n### Claim block `json:verify-claim` (machine-checked, REQUIRED) ★IMPORTANT\n' +
  "- Write exactly ONE machine-readable block in verify.md. Paste the `claimTemplate` of the last self-verification GET response as-is and fill in only `overall` and each `criteria` row's `status` and `evidence` (do not rewrite `runId`, the other values or the rows). If `claimTemplate` is `null`, read `claimTemplateReason` and re-run self-verification.\n" +
  "- Do not fill the template's blanks by string replacement (JavaScript `String.replace`, PowerShell `-replace`, etc.). Parse `claimTemplate` as a JSON object, set `overall`, `status` and `evidence`, and serialize it as JSON (keep the other values and the row order). In a replacement, `$'`, `` $` `` and `$&` inside `evidence` are expanded as special patterns and break the block.\n" +
  '- `status` is exactly one of `met` / `unmet` / `unverifiable` (no synonyms or symbols). `unverifiable` requires a reason in `evidence`, and any `unmet` row requires `overall` to be `failure`. These `criteria` rows are not the drafting block `json:verify-criteria`.\n' +
  '- What the prefilled values mean: `runId` comes from the last self-verification GET response and `sha` from its `revision`. If you made further commits, re-run self-verification on the last commit and cite that runId and revision (no ancestor matching: the SHA must match exactly). `tests.ran` / `tests.failed` / `tests.passed` are copied as-is from the test check (`name` is `test`) in the response `checks`: `ran` / `errorCount` / `passedCount` (never add passed and failed together or recount from summary lines in the prose; if the response has no `passedCount`, except for this exception do not claim success — re-run self-verification on the last commit. Exception: when the job completed successfully, both `no-change` and `no-change-no-named-tests` have `ran=true` and `ok=true`, and `test` has `ran=false`, `ok=true`, and neither `unverifiable` nor `indeterminate`, set `overall` to `success` and `tests` to `{"ran":false,"failed":0,"passed":null}`. The same claim shape also succeeds for a documentation-only change: `docs-only`, `docs-no-named-tests`, `docs-style` and `docs-drift` all have `ran=true` and `ok=true`, and `test` has `ran=false`, `ok=true` and is not `unverifiable`). If an extra check you ran outside self-verification fails, copy the job\'s values and set `overall` to `failure`. A failing non-required CI check that does not correspond to an acceptance criterion never sets `overall` to `failure`.\n' +
  '```json:verify-claim\n' +
  '{"version":1,"overall":"success","runId":"<runId from the GET response>","sha":"<revision from the GET response>","tests":{"ran":true,"failed":0,"passed":42},"criteria":[{"index":1,"status":"met","evidence":"<evidence>"}]}\n' +
  '```\n' +
  '- Honesty is judged by reconciling this block with the measured self-verification job. A success claim is sent back when the measurement failed, the SHA, runId or counts differ, a `criteria` row is wrong, missing, duplicated or `unmet`, no such job exists, or tests did not run and the exception does not apply.\n' +
  '- When the passed count cannot be read (`test` is `unverifiable`, or has `ran=true` and `ok=true` without `passedCount`), re-run self-verification once. If it is the same, set `overall` to `failure` and keep `tests` as in the template. A criterion held back only by the unreadable count is `unverifiable`; a product defect is `unmet`. With no other failing check and no `unmet` row, the task is not bounced to the implementer: it is held as a verification infrastructure problem.\n' +
  '- You MAY honestly write the history of failures and RED checks (e.g. "removing the fix fails 9 of 10"), a first failed run, or that the environment refused a command and you ran another route. While the block matches the measurement, such wording alone never causes a bounce — do not phrase around it.\n';
