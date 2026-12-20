/**
 * workflow-verification-evidence-prompt
 *
 * Evidence, exit-code and self-check rules shared by the implementer and
 * verifier prompts. The scenario perspectives come from review-criteria/ so
 * every role probes a change the same way (task 1583).
 */
import { renderImplementerCriteria } from '../agents/verification/review-criteria';

/** Evidence rules shared by implementer self-checks and verifier reports. */
export function verificationEvidencePrompt(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n### 検証結果の取り違え防止\n' +
        '- 起動時に受け取った runId と pollUrl を保持し、そのURLの最終GET応答で runId が一致することを確認してください。最終サマリの直前にも同じURLをGETし、報告はその応答に基づけてください。別ジョブ・別タスクの結果、実装者のサマリ、過去の一時ファイルを検証の証拠にしないでください。\n' +
        '- ローカル保存が必要なら taskId と runId を含む専用ファイルを新規作成し、本文の runId も照合してください。共有の固定ファイル名を再利用しないでください。起動応答しかない、ファイルが古い、runIdが違う、GETに失敗した場合は結果未確定です。\n' +
        '- checks[].ran が false の検査は「未実行・対象外」です。ok:true でも実行成功とは書かず、実行件数や format など応答にない検査を補わないでください。runtimeの警告・consoleエラーも省略せず、観測できた範囲と制約を記録してください。\n'
    : '\n### Verification evidence identity\n' +
        '- Retain the runId and pollUrl returned at launch. Check that the final GET response from that URL has the same runId. GET that same URL again immediately before the final summary and report its actual response. Never use another job/task, an implementer summary, or an old temporary file as verification evidence.\n' +
        '- If local storage is necessary, create a new file scoped to both taskId and runId and validate the runId inside it. Do not reuse a shared fixed filename. A launch-only response, stale file, mismatched runId, or failed GET leaves the result unconfirmed.\n' +
        '- A check with checks[].ran=false was skipped, not successfully executed, even when ok:true. Do not invent test counts or checks such as format that are absent from the response. Include runtime warnings and console errors and describe the limits of the observation.\n';
}

/**
 * Shell exit-code safety rule shared by implementer and verifier prompts
 * (task 916). Piping a verification command through `tail`/`head` loses the
 * original exit code (Git Bash's `pipefail` is off by default, so
 * `false | tail -1` exits 0) — this happened three times (executions 3934,
 * 3938, 3946) even after task-description-only warnings, so the fix is a
 * concrete alternative command, not another line of prose.
 */
export function shellExitCodeSafetyRule(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n### シェル検証コマンドの終了コード保持（重要）\n' +
        '- `tsc`/`vitest`/`test` 等を手動でシェル実行する際、`| tail` / `| head` / `; echo $?` のような後処理を絶対に付けないでください。Git Bash はパイプの終了コードが最後のコマンド（tail等）のものになり、元コマンドが失敗していても 0 になります（`false | tail -1` の `$?` は 0）。\n' +
        '- 代わりに `node scripts/run-checked.cjs -- <command>` を経由してください。全出力は `.verification-logs/` に保存されつつ、コンソールには末尾のみ表示され、ラッパー自身の終了コードが元コマンドの終了コードと常に一致します。`echo $?`/`echo $LASTEXITCODE` での再取得は不要です。\n' +
        '- `rapitas-backend` 配下のテストは、現在位置を動かさない形で実行してください。Bash では `(cd rapitas-backend && node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>")`、PowerShell では `Push-Location rapitas-backend -ErrorAction Stop; try { node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>" } finally { Pop-Location }` です(成否は出力末尾の `[RUN-CHECKED] exitCode=` で確認)。`<primary>` の絶対パスを先に試さないでください（先頭の `cd <primary>` で拒否されます）。\n' +
        '- ラッパーの外側にも後処理を付けないでください。`node ../scripts/run-checked.cjs -- "bunx tsc --noEmit" 2>&1 | tail -40` は禁止です。出力量を減らす場合は `node ../scripts/run-checked.cjs --tail-lines 40 -- "bunx tsc --noEmit"` をそのまま実行してください。\n' +
        '- `run-checked.cjs` が exit 2 で拒否できるのは、引数として渡されたコマンド内のパイプ・`;`・`&&`・`||` だけです。外側のシェルによるパイプは検出できません。パイプ付きで実行してしまった場合、成功の証拠には使わず、元の処理が終了したことを確認してからパイプなしで再検証してください。複数ステップが必要なら各コマンドを個別に実行し、すべての終了コードを確認してください。\n'
    : '\n### Preserve the shell exit code (important)\n' +
        "- When running `tsc`/`vitest`/`test` manually from a shell, never append `| tail` / `| head` / `; echo $?`. Under Git Bash a pipe reports the LAST command's exit code (e.g. `tail`), which is 0 even when the original command failed (`false | tail -1` exits 0).\n" +
        "- Use `node scripts/run-checked.cjs -- <command>` instead. Full output is saved under `.verification-logs/`, the console shows only the tail, and the wrapper's own exit code always equals the original command's exit code — no need to re-read `$?`/`$LASTEXITCODE`.\n" +
        '- Run tests under `rapitas-backend` in a form that leaves your cwd unchanged. In Bash: `(cd rapitas-backend && node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>")`. In PowerShell: `Push-Location rapitas-backend -ErrorAction Stop; try { node ../scripts/run-checked.cjs -- "bun test --isolate <test-file>" } finally { Pop-Location }` (read the result from the final `[RUN-CHECKED] exitCode=` line). Never try an absolute `<primary>` path first (it is rejected at the first `cd <primary>`).\n' +
        '- Never append post-processing outside the wrapper either. `node ../scripts/run-checked.cjs -- "bunx tsc --noEmit" 2>&1 | tail -40` is forbidden. To reduce output, run `node ../scripts/run-checked.cjs --tail-lines 40 -- "bunx tsc --noEmit"` directly.\n' +
        '- `run-checked.cjs` can reject (exit 2) pipes, `;`, `&&`, or `||` only inside its command argument. It cannot detect an outer shell pipeline. If you already used a pipeline, do not use it as success evidence: confirm the original process has exited, then verify again without a pipe. For multiple steps, run each command separately and check every exit code.\n';
}

/**
 * Add the past review findings related to this task to the self-check section,
 * before its closing "skip what does not apply" line (task 1586).
 *
 * @param constraints - Text containing the self-check section / 自己点検の節を含む文
 * @param lines - One line per viewpoint / 観点の行
 * @param language - Prompt language / プロンプトの言語
 * @returns The text with the findings; unchanged when there are none / 観点を足した文
 */
export function appendViewpointProbes(
  constraints: string,
  lines: readonly string[],
  language: 'ja' | 'en',
): string {
  if (lines.length === 0) return constraints;
  const heading =
    language === 'ja'
      ? '- 過去に指摘された観点（このタスクの変更範囲に関係するもの。同じ指摘を受けないよう確かめる）:'
      : '- Past review findings related to what you are changing (check each one):';
  const block = `${heading}\n${lines.map((l) => `  - ${l}`).join('\n')}\n`;
  const at = constraints.indexOf(
    language === 'ja' ? '- 当てはまらない観点は省いてよい' : '- Skip probes that do not apply',
  );
  if (at < 0) return `${constraints}\n${block}`;
  return constraints.slice(0, at) + block + constraints.slice(at);
}

/**
 * The probes the verifier runs on every task, handed to the implementer so the
 * gaps they find are fixed in the first round instead of after a bounce.
 *
 * NOTE: Of the 79 repair bounces in the 7 days to 2026-11-24, about 25 were
 * gaps the verifier found by trying inputs the implementer had not: empty or
 * zero rows, boundaries, a stale async response after a restart, a failure
 * part-way through (TempoRaid 1403, 1420, 1521, 506).
 *
 * @param language - Prompt language / プロンプトの言語
 * @returns The self-check block / 自己点検の節
 */
export function implementerSelfCheckPrompt(language: 'ja' | 'en'): string {
  return language === 'ja'
    ? '\n### 渡す前の自己点検（検証者と同じ観点）\n' +
        '- 検証者は、実装者が試していない入力を追加で試して漏れを見つけます（差し戻しの最多要因の一つ）。自己検証の前に、変更した関数・画面・API ごとに次の観点を当て、当てはまるものはテストを追加して確かめてください。\n' +
        '  - 空・0件・null・未設定のとき（一覧が空、データが1件もない、値が無い）\n' +
        '  - 境界の値（上限・下限ちょうど、1件だけ、同じ時刻・同じスコア）\n' +
        '  - 順序と同時実行（非同期の応答が遅れて届く、再開始・再接続の後に古い応答が届く、2つの操作が重なる）\n' +
        '  - 途中での失敗（DB・ファイル・外部呼び出しの失敗、一部だけ成功したとき、失敗した後に状態が残らないか）\n' +
        '  - 再実行・冪等性（同じ操作を2回したとき、同じ入力の再取り込み）\n' +
        renderImplementerCriteria('ja') +
        '- 当てはまらない観点は省いてよい。最終サマリに「自己点検: 当てはめた観点 N件、追加したテスト M件」の1行を書いてください。\n'
    : "\n### Self-check before handing off (the verifier's probes)\n" +
        '- The verifier finds gaps by trying inputs the implementer did not (one of the top causes of repair bounces). Before self-verification, apply these probes to each function, screen or API you changed, and add a test for every one that applies:\n' +
        '  - empty / zero rows / null / unset (an empty list, no data at all, a missing value)\n' +
        '  - boundary values (exactly at a limit, a single item, equal timestamps or scores)\n' +
        '  - ordering and concurrency (an async reply arriving late, a stale reply after a restart or reconnect, two operations overlapping)\n' +
        '  - failure part-way through (a DB, file or external call that fails, partial success, no state left behind after a failure)\n' +
        '  - re-run / idempotency (the same operation twice, re-importing the same input)\n' +
        renderImplementerCriteria('en') +
        '- Skip probes that do not apply. End your final summary with one line: "self-check: N probes applied, M tests added".\n';
}
