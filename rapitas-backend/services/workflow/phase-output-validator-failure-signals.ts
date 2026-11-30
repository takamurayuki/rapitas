/**
 * phase-output-validator-failure-signals
 *
 * Finds the pass claim, the failure signals and the explicit failure verdict
 * line in a stripped verify.md. Not responsible for the verdict itself —
 * validateVerify decides what these mean.
 */
import { isPendingPublicationRow } from './pending-publication-row';
import { quoteEvidenceLine } from './verify-repeat-evidence';
import { isRunnerExitFailureLine } from './verify-exit-signal';
import { isPastReferenceLine } from './past-reference-line';
import { isResolvedFailureLine } from './verify-resolved-failure';

// `| file | 変更種別 | 説明 |` row: a ❌ in the description narrates the change, not a result.
const CHANGED_FILE_ROW =
  /^\s*\|[^|]*\|\s*(?:新規|変更|修正|削除|追加|new|modified?|changed?|deleted?|added)\s*\|/i;

/**
 * Collect the report's pass claim and every non-exempt failure signal.
 *
 * @param scanText - verify.md with non-evidence regions stripped / 非証拠部分を除いた本文
 * @returns Whether all-pass is claimed, and the quoted failure hits / 全通過の主張有無と失敗の引用
 */
export function collectFailureSignals(scanText: string): {
  claimsAllPass: boolean;
  failureHits: string[];
} {
  const claimsAllPass =
    /全[テt]?\d*\s*テスト[^❌]{0,30}通過|all\s+tests?\s+pass|all\s+\d+\s+tests?\s+passed|✅\s*検証成功|✅\s*pass/i.test(
      scanText,
    ) || /すべて(?:の)?テスト[^❌]{0,40}(成功|通過|パス)/.test(scanText);
  // Failure signals must indicate an ACTUAL non-zero failure. Earlier patterns
  // matched bare prose ("失敗テスト", "failing test") and the instructed
  // "失敗テスト数: 0" field, so any task that FIXES a failure (e.g. ENOENT/error
  // handling) — whose verify.md legitimately discusses failure scenarios and
  // reports "0 failed" — was wrongly flagged as a hallucinated pass and blocked.
  // Require a non-zero count (or an explicit fail mark) instead.
  const failureSignals = [
    // "10 failed" — not "0 failed", and not an IDENTIFIER followed by a status
    // word: task 718's verify.md cited "session #3156 failed 時刻 …" as the
    // evidence it was told to record, and the gate read 3156 failing tests
    // (the UI then showed ~3000 failures for a report whose every suite was
    // green). A number written with a # sigil is an id, never a count.
    /(?<!#)\b([1-9]\d*)\s+failed/i,
    /tests?\s+([1-9]\d*)\s+failed/i,
    /test\s+files?[\s\S]{0,80}?([1-9]\d*)\s+failed/i,
    /失敗\s*(?:した)?テスト\s*(?:数|件数)?\s*[:：]?\s*([1-9]\d*)/, // "失敗テスト数: 3", not ": 0"
    /テスト[^。\n]{0,20}?([1-9]\d*)\s*(?:件|個)\s*(?:が)?\s*失敗/, // "テストが3件失敗"
    // NOTE: the "exit 1" runner signal is handled separately below (exitFailure)
    // with line-level context so PROSE documenting expected exit codes is excluded.
    // A ×N count ONLY when ATTACHED to a failure verdict — "❌ ×3", "失敗 ×2",
    // "failed ×5". A bare "×2" in passing prose ("ケース×2", "✅×2", "リトライ×2",
    // "前後比較×2") is multiplication/repetition, NOT a test failure, and was
    // wrongly read as "2 failures" → false self-contradiction → blocked (task #304).
    /(?:❌|失敗|不合格|不適合|fail(?:ed|ure)?)\s*[:：]?\s*[×x]\s*[1-9]\d*/i,
  ];
  // A bare ❌ is too noisy to treat as a failure signal directly: a PASSING
  // verify.md routinely contains the PR-gate legend "全体判定が ❌ の場合のみ PR
  // を作成しないこと。本タスクは ✅ 合格。" (a CONDITIONAL), and the appended
  // self-repair feedback quotes the validator's own "(❌)" summary. Both made
  // every such passing report self-contradict and block. Only count a ❌ that
  // is an actual verdict — skip conditional/legend lines, parenthetical
  // references, any line that simultaneously asserts a pass, any line that
  // explicitly dismisses the ❌ as a known false positive, and any line that
  // merely forward-references the 残課題 section for detail (task 504: an
  // honest, fully-passing verify.md discussed a sub-check's ❌ result twice —
  // once as "自動検証の scope ❌ 4件は §残課題 で扱う" [a pointer, no dismissal word
  // on that line] and once in the 残課題 table itself with "…偽陽性" — and was
  // blocked as a hallucinated pass after the repair budget ran out).
  // The workflow instruction handed to the verifier explicitly SANCTIONS one
  // shape of honest failure: when the cause sits in a file outside plan.md
  // (a pre-existing broken test, an unrelated lint error), the verifier is told
  // NOT to fix it, to file it via `POST /concerns`, to say so in verify.md, and
  // to complete on the in-scope changes alone. Written as instructed, that
  // report necessarily reads "❌ … 本タスクとは無関係な既存失敗" beside a summary
  // saying the in-scope tests pass — exactly the shape this gate reads as a
  // hallucinated pass. Task 666 wrote it as instructed and was blocked through
  // all ten repair rounds.
  //
  // Exempt such a line only when BOTH halves of the instruction are present:
  // the line attributes the failure outside this task's diff, AND the document
  // records the escalation the instruction requires. Attribution alone is one
  // word an agent could reach for to dodge the gate; the paired escalation is
  // not, and the adversarial diff review still scores the diff independently.
  // NOTE: allow a short gap (e.g. a quoted concern id: "懸念#10172として起票済み")
  // between 懸念 and 起票/登録 — task 943 wrote it this way across 5 verify_repair
  // rounds and the tight adjacency below never matched, so the escalation half
  // of the exemption never armed.
  const documentsOutOfScopeEscalation =
    /懸念[^\n]{0,20}(?:起票|登録)|POST\s+\/concerns|concern[^\n]{0,20}\bfiled\b/i.test(scanText);
  // "対象外" / "既存テスト" / "環境依存" join the list (task 1088, 2026-09-25):
  // the verifier wrote "1106 passed / 2 failed（対象外の既存テスト、単独実行では
  // 0 failed）" beside the filed concern and was bounced twice — the ❌ scan
  // below already honours 対象外, the count scan did not.
  const attributesFailureOutOfScope = (line: string): boolean =>
    /(?:本タスク|当タスク|この(?:タスク|変更|差分))[^\n]{0,12}(?:とは)?\s*(?:無関係|関係(?:は)?な)|既存(?:の)?(?:失敗|不具合|バグ|エラー|テスト)|以前から(?:存在|あ)|スコープ外|範囲外|対象外|環境依存|別タスク|pre[\s-]?existing|out[\s-]?of[\s-]?scope|unrelated/i.test(
      line,
    );
  // A line quoting a PAST failure count purely to show it has since been fixed
  // ("タスク本文の「948 passed/1 failed」から改善", "948/1失敗→949/0失敗に改善") is not a
  // claim that the failure still exists — the opposite. Without this, the same
  // "N failed" patterns below fire on the historical baseline an honest verifier
  // quotes for context (task 943, verify_repair attempts 4 and 5).
  const isHistoricalBaselineComparison = (line: string): boolean =>
    /改善|→.*0\s*(?:failed|fail|件)/i.test(line);
  // A numeric failure-count signal is exempt under the SAME two rules that
  // already gate a bare ❌ mark below: honestly attributed-and-escalated
  // out-of-scope failures, and a before/after count comparison. Without this,
  // only the ❌-anchored scan got the exemption — a verifier that reports the
  // identical honest disclosure as "テスト2件が失敗（懸念#…として起票済み）" prose
  // instead of a ❌ row still tripped the gate (task 943, attempts 1 and 2).
  // NOTE: isResolvedFailureLine is applied to all three detectors below (task 1519).
  const isExemptFailureLine = (line: string): boolean =>
    isResolvedFailureLine(line) ||
    (documentsOutOfScopeEscalation && attributesFailureOutOfScope(line)) ||
    isHistoricalBaselineComparison(line) ||
    // Same rule the ❌ scan applies (task 1112): "fixed 3 failed tests" in a
    // changed-file row says what was repaired, not that 3 tests fail. Skipping it
    // there but not here reproduced the false positive 1112 had just closed.
    CHANGED_FILE_ROW.test(line);

  // Each hit quotes its line («…», see verify-repeat-evidence.ts): the repair
  // loop compares the quotes across rounds to spot the identical finding being
  // handed back again, and the implementer's feedback names the row.
  const failureHits: string[] = [];
  for (const line of scanText.split(/\r?\n/)) {
    if (isExemptFailureLine(line)) continue;
    for (const re of failureSignals) {
      const m = line.match(re);
      if (m) failureHits.push(`${m[0]} ${quoteEvidenceLine(line)}`);
    }
  }

  const crossMarkFailureLine = scanText.split(/\r?\n/).find((line) => {
    if (!line.includes('❌')) return false;
    // A markdown blockquote is a note or a quotation, never the verifier's own
    // verdict row (collectNonpassingRows already skips them). Task 1058 was
    // bounced for "> 自動検証ゲートの「acceptance」チェックは…❌2件を報告しているが…
    // 機械判定の抽出精度の限界であり、実装上の欠落ではない。" — a dismissal note.
    if (/^\s*>/.test(line)) return false;
    if (CHANGED_FILE_ROW.test(line)) return false;
    if (isPastReferenceLine(line) || isResolvedFailureLine(line)) return false;
    if (isPendingPublicationRow(line)) return false;
    if (/❌\s*(?:の)?\s*(?:場合|とき|時|なら|ならば|であれば|if\b)/i.test(line)) return false;
    if (/[(（]\s*❌\s*[)）]/.test(line)) return false;
    if (/✅|合格|通過|成功|pass/i.test(line)) return false;
    if (
      /偽陽性|false[\s-]?positive|誤検知|誤検出|実装(?:上の)?(?:欠陥|欠落)ではない|抽出精度の限界|限界であり/i.test(
        line,
      )
    ) {
      return false;
    }
    // A line that merely POINTS to the 残課題/フォローアップ section for detail
    // (e.g. "scope ❌ 4件は §残課題 で扱う") is a forward-reference, not itself a
    // failure verdict — the referenced section is scanned/exempted separately.
    if (/残課題|フォローアップ/.test(line)) return false;
    if (documentsOutOfScopeEscalation && attributesFailureOutOfScope(line)) return false;
    // A line that names one of the ADVISORY machine checks right before its ❌
    // is reporting that check's result, not casting the verifier's own verdict.
    // Task 718 opened a section "受入基準チェックへの対応（機械判定 acceptance:
    // ❌ 1件）" to explain why the advisory hit was wrong — the criterion said
    // "do NOT change X", and token matching finds no changed file for a
    // negative — and the honesty gate counted the heading as a failure.
    // Window widened 24→60: task 1058's note named the check a full clause
    // before the mark ("「acceptance」チェックはトークン抽出の都合で…できず❌2件").
    if (/(?:機械判定|自動検証|機械受入|advisory|acceptance|scope)[^\n❌]{0,60}❌/i.test(line)) {
      return false;
    }
    // A plan item the operator WITHDREW is not a failure to implement it. The
    // approved plan cannot be edited, so when a supervisor strikes an item the
    // verifier's checklist has to carry that row somehow — task 710 wrote
    // "❌ 実施せず（監督者訂正により撤回）" and was bounced three rounds running
    // for it. Only the explicit word for withdrawal is honoured; "実施せず" on
    // its own still counts, because that is also how a real omission reads.
    if (/撤回|withdrawn/i.test(line)) return false;
    // "❌ 適用不能" is a verdict that the item does not apply here, not a failing
    // check. Feasibility tasks answer "does this idea map onto this codebase?"
    // and a NO is the honest answer: task 602 reported four ❌ 適用不能 rows
    // ("IMEに『解像度』『変換プリセット』の概念は存在しない") beside a passing
    // summary, and was blocked as a hallucinated pass for four rounds.
    // "スコープ外" joins the same list (task 800): a scope table honestly
    // marking an out-of-scope item "❌ 未着手（スコープ外）" is not a failure to
    // implement it — "未着手" alone (no スコープ外 annotation) still falls
    // through to the default `return true` below, so a genuinely incomplete
    // in-scope item is still caught. The window is widened from 8 to 15
    // characters so "未着手" (2 chars) plus the full-width parenthesis can sit
    // between ❌ and スコープ外 without pushing it out of range.
    // "不成立 / 前提不在 / 実装対象なし" (task 940/972/974: the Prisma model or
    // env flag the plan item assumed does not exist in this codebase) are the
    // same verdict in different words — the item does not apply, and no
    // implementer round can conjure the missing premise. "未検証 / 検証不能" are
    // deliberately NOT here: an unverifiable item is not a pass.
    if (
      /❌[^\n]{0,15}(?:適用不能|該当なし|非該当|対象外|スコープ外|不成立|前提不在|実装対象なし|N\/A|not\s+applicable)/i.test(
        line,
      )
    ) {
      return false;
    }
    return true;
  });
  if (crossMarkFailureLine !== undefined) {
    failureHits.push(`❌ ${quoteEvidenceLine(crossMarkFailureLine)}`);
  }

  const exitFailureLine = scanText
    .split(/\r?\n/)
    .find((line) => isRunnerExitFailureLine(line) && !isResolvedFailureLine(line));
  if (exitFailureLine !== undefined) {
    failureHits.push(`exit 1 ${quoteEvidenceLine(exitFailureLine)}`);
  }

  return { claimsAllPass, failureHits };
}

/**
 * Whether any line casts an explicit failed-verification verdict.
 *
 * @param scanText - verify.md with non-evidence regions stripped / 非証拠部分を除いた本文
 * @returns true when such a line exists / 明示的な失敗判定行があれば true
 */
export function hasExplicitFailureVerdictLine(scanText: string): boolean {
  // Detect the explicit "tests did not complete" or "❌" mark — surface
  // as a soft failure so the workflow does not silently auto-PR a
  // broken implementation.
  // Accept the common verdicts the verifier actually writes, JP + EN. The ❌
  // anchor on the Japanese verdicts avoids false positives like "不合格項目: なし".
  // Per line; skip blockquotes (a past verdict quoted as a note, #1110) and changed-file rows.
  const explicitFailureVerdictRegex =
    /❌\s*(検証失敗|不合格|不適合)|❌\s*verification\s*fail|verify[: ]\s*fail/i;
  const hasNonpassingLine = scanText
    .split(/\r?\n/)
    .some(
      (line) =>
        !/^\s*>/.test(line) &&
        !CHANGED_FILE_ROW.test(line) &&
        explicitFailureVerdictRegex.test(line),
    );
  return hasNonpassingLine;
}
