/**
 * Workflow Implementer Constraints Prompt
 *
 * The implementer's strict-constraints block (ja/en): code-only scope, the
 * self-verification API and how to wait for its verdict in the foreground.
 * Split out of workflow-role-prompts.ts (300-line threshold); does not build
 * the other roles' texts.
 */
import {
  verificationEvidencePrompt,
  shellExitCodeSafetyRule,
  implementerSelfCheckPrompt,
} from './workflow-verification-evidence-prompt';
import * as testScope from './workflow-test-scope-rule';
import { PRIMARY_CHECKOUT_GUIDANCE } from './primary-checkout-guidance';

// NOTE: Task 1582 — run 7975 started Monitor, wrote that it was waiting for the
// runId and ended its turn. rapitas runs the CLI as one `--print` turn, so the
// notification never arrived and the run was recorded as finished before the
// verdict. Background waiters are also denied at launch (claude-args.ts /
// claude-spawn-env.ts); this tells the agent what to do instead.
const FOREGROUND_WAIT_RULE_JA =
  '- **自己検証の結果は表で待つ（裏で待つことの禁止）**: Monitor・ScheduleWakeup・CronCreate・Bash の run_in_background・末尾の `&`・Start-Process で結果を裏で待たないでください。rapitas はエージェントを1回答えたら終わる形（`--print`）で動かしているため、裏で待っても知らせは届かず、番を終えた時点で実行は終わり扱いになります。`status` が `running` の間は番を終えないでください。待つときは `waitSeconds=90` 付きの GET を1回のコマンドで呼び、`running` が返ったらもう一度呼んでください（合計900秒まで。sleep を重ねて待たない）。900秒を超えても `running` のままなら、検証を「未確定」と最終サマリに書いて番を終えてください。\n';

const FOREGROUND_WAIT_RULE_EN =
  '- **Wait for the self-verification verdict in the foreground (no background waiting)**: do not wait for the result with Monitor, ScheduleWakeup, CronCreate, Bash run_in_background, a trailing `&`, or Start-Process. rapitas runs the agent as a single answer (`--print`), so a background notification never reaches you and the run is recorded as finished the moment you end your turn — do not end your turn while `status` is `running`. Wait by calling the GET with `waitSeconds=90` in one command and calling it again whenever `running` comes back (900 seconds in total; do not stack sleeps). If it is still `running` after 900 seconds, record verification as unconfirmed in your final summary and end your turn.\n';

// NOTE: Task 1602 — each failing check in the self-verify response now carries
// the files, the real gate's message and a fix hint. Without this rule an
// implementer fixed the first item, re-ran, and handed over a partially red run.
const FAILED_CHECKS_RULE_JA =
  '- **落ちた検査をすべて直してから自己検証をやり直し、通ってから終える**: 自己検証の応答が `ok:false` なら、`checks` のうち `ok:false` の検査を、それぞれの `failureFiles`（対象のファイル）・`gateMessage`（本物のゲートでの扱い）・`fixHint`（直し方）を見て1つ残らず直してください。直したら POST から自己検証をやり直し、`ok:true` になってから終えてください。3回やり直しても通らない場合だけ、残った検査名と理由を最終サマリに書いて終えてください。\n';

const FAILED_CHECKS_RULE_EN =
  '- **fix every failed check before re-running self-verification, and finish only when it passes**: when the self-verify response is `ok:false`, fix every check in `checks` with `ok:false`, using its `failureFiles` (where), `gateMessage` (what the real gate reports) and `fixHint` (how to fix). Then re-run self-verification from the POST, and finish only once it returns `ok:true`. Only if it still fails after 3 re-runs, end with the remaining check names and why in your final summary.\n';

// NOTE: Task 1583 — the server holds the handoff to the verifier until the
// self-check record for the latest run is complete (self-check-apply.ts), so
// the implementer must know the procedure and the request shape.
function selfCheckRuleJa(taskId: number): string {
  return (
    '- **検証に出す前の自己確認（必須・POST /self-check）**: 自己検証が `completed` になったら、応答の `selfReview`（`scenarioRows` と `findings`）を読んで次を行ってください。`selfReview` は観点の違う軽いモデルが差分のレビューと同じ基準で見て、上位モデルが束ね、ファイルと行の実在を確かめた参考の指摘で、合否は決めません。\n' +
    '  - このパネルは1タスクにつき1回だけ走ります。再実行はモデルを呼ばず指摘を持ち越し、指摘のファイルが変われば解消扱いになります。却下は引き継がれないので、`/self-check` を送るたびに全件を入れてください。\n' +
    '  1. 機械の検査が落ちていれば、直して自己検証をやり直す。\n' +
    '  2. `findings` の指摘は、本物なら直して自己検証をやり直す（直したことは再実行で示す。`fixed` は受け付けられません）。外れなら根拠（10文字以上）を書いて却下する。minor は直さなくてよい。\n' +
    '  3. `scenarioRows` の各行（場面ID `AC{n}-{観点}`）に、その場面を示すテストファイルのパスか、対象外の理由（10文字以上）を対応づける。\n' +
    `  4. \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/self-check -H "Content-Type: application/json; charset=utf-8" --data-binary @<UTF-8 で書いた JSON ファイル>\` を送る。本文の例: \`{"runId":"<最新の runId>","rows":[{"id":"AC1-main","tests":["services/x.test.ts"]},{"id":"AC1-duplicate","notApplicable":"一度しか呼ばれない読み取り専用の関数"}],"dismissals":[{"key":"<findings[].key>","reason":"services/x.test.ts:12 で既に確かめている"}]}\`\n` +
    '  5. 応答 `{"ready":true|false,"blockers":[...],"notes":[...]}` の `ready` が `true` になるまで、`blockers` を直して 1〜4 をやり直す。コードを直したら自己検証からやり直し、新しい runId で記録する。コミットも「変更」と判定され、やり直しになる。コミットするなら自己検証の前に済ませ、`ready:true` のあとは編集もコミットもせずに終えてください。\n' +
    '- **run-verification の実行中はコードを書き換えないでください**。検査中に変わると自己検証が確定せず（`inputs_changed_during_check`）、検証に進めません。直すのは結果が出てからにし、直したら自己検証をやり直してください。\n' +
    '- `ready:false` のまま終えると、検証には進まず実装に戻されます（2回続くと質問になります）。どうしても直せない場合は、終える前にまずラピに聞き（下記「まずラピに聞く」）、ラピの答えが得られなければ question.md で質問してください（`kind: execution_continuation`）。\n'
  );
}

function selfCheckRuleEn(taskId: number): string {
  return (
    "- **Self-check before handing off (REQUIRED — POST /self-check)**: once self-verification is `completed`, read `selfReview` (`scenarioRows` and `findings`) in the response. `selfReview` is advisory: small models with different lenses review your diff by the diff review's own criteria, bundled by a higher model, keeping only existing file and line locations; it decides nothing.\n" +
    '  - This panel runs once per task. A re-run calls no model and carries the findings over; a finding is resolved once its file changes. Dismissals are not carried, so send every dismissal in each `/self-check`.\n' +
    '  1. If a machine check failed, fix it and re-run self-verification.\n' +
    '  2. For each finding: if it is real, fix it and re-run self-verification (a fix is shown by the re-run; `fixed` is not accepted). If it is wrong, dismiss it with a reason of 10+ characters. Minor findings need no fix.\n' +
    '  3. Map every `scenarioRows` row (scenario id `AC{n}-{perspective}`) to the test file that shows it, or to a not-applicable reason of 10+ characters.\n' +
    `  4. Send \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/self-check -H "Content-Type: application/json; charset=utf-8" --data-binary @<UTF-8 JSON file>\`. Body example: \`{"runId":"<latest runId>","rows":[{"id":"AC1-main","tests":["services/x.test.ts"]},{"id":"AC1-duplicate","notApplicable":"read-only function called once"}],"dismissals":[{"key":"<findings[].key>","reason":"already covered by services/x.test.ts:12"}]}\`\n` +
    '  5. Repeat 1–4, fixing the `blockers`, until the response `{"ready":true|false,"blockers":[...],"notes":[...]}` says `ready:true`. After any code change, re-run self-verification first and record against the new runId. A commit also counts as a change and forces a re-run. If you commit, commit before self-verification; after `ready:true`, neither edit nor commit — just finish.\n' +
    '- **Do not edit code while run-verification is running**: a change mid-check leaves the run unconfirmed (`inputs_changed_during_check`) and the task is held before the verifier. Wait for the result, then fix and re-run.\n' +
    '- Finishing with `ready:false` sends the task back to you instead of the verifier (twice in a row becomes a question). If you cannot clear it, ask Rapi first (see "ask Rapi first" below) and, only if no answer comes from Rapi, ask via question.md before finishing (`kind: execution_continuation`).\n'
  );
}

// NOTE: Task 1743 — the implementer stopped to ask at every edge case, so the
// plan was rebuilt again and again until the question budget blocked the task.
function edgeCaseRuleJa(taskId: number): string {
  return (
    '- **実装中に見つけた端のケースは、止まらずに残課題にする**: 端のケースについて質問してよいのは、次のいずれかに当たるときだけです（そのときも、まずラピに聞き、ラピの答えが得られないときだけ question.md で質問します）: (1) 受入条件を満たせない (2) 保護パスかスキーマに触れる必要がある (3) 運用者の作業が必要（選択肢に `requiresOperatorAction: true` を付ける）。\n' +
    `  - それ以外の端のケースは質問せず、懸念を起票し、最終サマリにも「残課題」として書いて、実装を続けてください。起票: \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/concerns -H "Content-Type: application/json; charset=utf-8" --data-binary @<UTF-8 で書いた JSON ファイル>\`。本文の例: \`{"title":"要約","detail":"何が起き、なぜ重要か","type":"bug","severity":"low","location":"path/to/file.ts:行","originTaskId":${taskId}}\`\n` +
    '  - 起票が失敗した、または保存されなかった（`stored` が false）場合も、再送や質問はせず、結果と内容を最終サマリに書いて続けてください。\n' +
    '  - ここでいう端のケースは、受入条件にも plan.md のチェックリスト項目にも当たらないものです。受入条件と plan の項目は残課題にできません。\n' +
    '  - 例外（これまでどおり残る質問の経路）: 自己確認（/self-check）がどうしても解消しない場合と、plan.md の項目が不可能・不適切な場合は、上の3つに当たらなくても、まずラピに聞き、ラピの答えが得られなければ question.md で質問してください。\n'
  );
}

function edgeCaseRuleEn(taskId: number): string {
  return (
    '- **Edge cases found during implementation become follow-ups, not stops**: ask about an edge case only when one of these applies (even then, ask Rapi first and use question.md only if no answer comes from Rapi): (1) an acceptance criterion cannot be met, (2) a protected path or the schema must be touched, (3) operator action is required (mark that option `requiresOperatorAction: true`).\n' +
    `  - For any other edge case, do not ask: file a concern, record it as a follow-up in your final summary, and continue implementing. File it with: \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/concerns -H "Content-Type: application/json; charset=utf-8" --data-binary @<UTF-8 JSON file>\`. Body example: \`{"title":"summary","detail":"what happens and why it matters","type":"bug","severity":"low","location":"path/to/file.ts:line","originTaskId":${taskId}}\`\n` +
    '  - If filing fails or nothing is stored (`stored` is false), do not retry or ask: write the result and the content in your final summary and continue.\n' +
    '  - An edge case here is one that is neither an acceptance criterion nor a plan.md checklist item. Those can never become follow-ups.\n' +
    '  - Exceptions (existing question paths that remain): when the self-check (/self-check) cannot be cleared, or a plan.md item is impossible or wrong, ask Rapi first even if none of the three applies, and use question.md only if no answer comes from Rapi.\n'
  );
}

// NOTE: Task 1605 — every mid-implementation question used to end the phase via
// question.md (12 on 2026-11-28, each a re-run). ラピ answers the delegated kinds
// in place; the server refuses the rest, so question.md stays the fallback.
function askRapiRuleJa(taskId: number): string {
  return (
    '- **question.md を書く前に、まずラピに聞く（POST /ask-rapi）**: 迷って質問したくなったら、まずラピに聞き、ラピの答えが得られなければ question.md を書いてください。ラピは委任された種類の質問ならその場で答え、あなたは同じ段階のまま続けられます。\n' +
    `  1. ラピへの本文 \`{"question":"<question.md と同じ Markdown。末尾に json:options ブロック、トップレベルに \\"kind\\": \\"execution_continuation\\">"}\` を UTF-8 の JSON ファイルに書き、\`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/ask-rapi -H "Content-Type: application/json; charset=utf-8" --data-binary @<JSON ファイル>\` を送る。応答は \`{"askId":"...","status":"pending|answered|refused|timed_out|unavailable","pollUrl":"...","fallback":"continue|question_md"}\`。\n` +
    '  2. `status` が `pending` の間は、「10秒の sleep と `GET http://127.0.0.1:3001<pollUrl>` 1回」だけの短いコマンドを最大13回繰り返す（裏で待たない）。\n' +
    '  3. ラピの答えが `status:"answered"` なら、`answer.selections` の選択に従って同じ段階のまま実装を続け、最終サマリに `askId` と選んだキーを書く。このときラピの答えがあるので question.md は書かない。\n' +
    '  4. それ以外（`refused`・`timed_out`・`unavailable`）、curl の失敗、13回待っても `pending` のとき、つまりラピの答えが得られないときだけ、いままでどおり question.md を保存して終える。\n' +
    '  - ラピに聞けるのは1回の実行で3回までです（4回目はサーバーが断ります）。超えたらラピの答えは得られないので question.md に戻してください。\n'
  );
}

function askRapiRuleEn(taskId: number): string {
  return (
    '- **Before writing question.md, ask Rapi first (POST /ask-rapi)**: when you are unsure, ask Rapi first; only if no answer comes from Rapi, write question.md. Rapi answers a delegated kind of question on the spot, so you continue in the same phase.\n' +
    `  1. Write the body for Rapi \`{"question":"<the same Markdown as question.md, ending with the json:options block with top-level \\"kind\\": \\"execution_continuation\\">"}\` to a UTF-8 JSON file and send \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/ask-rapi -H "Content-Type: application/json; charset=utf-8" --data-binary @<JSON file>\`. The response is \`{"askId":"...","status":"pending|answered|refused|timed_out|unavailable","pollUrl":"...","fallback":"continue|question_md"}\`.\n` +
    '  2. While `status` is `pending`, repeat a short command that only sleeps 10 seconds and sends one `GET http://127.0.0.1:3001<pollUrl>`, up to 13 times (never wait in the background).\n' +
    '  3. If Rapi answers with `status:"answered"`, follow the choices in `answer.selections`, keep implementing in the same phase, and write the `askId` and the chosen keys in your final summary. Rapi has answered, so do not write question.md.\n' +
    '  4. Otherwise (`refused`, `timed_out`, `unavailable`), when curl fails, or when it is still `pending` after 13 polls, no answer came from Rapi: only then, write question.md and finish as before.\n' +
    '  - You may ask Rapi at most 3 times per run (the server refuses the 4th). Beyond that no answer comes from Rapi, so go back to question.md.\n'
  );
}

/**
 * Build the implementer constraints block for one task.
 *
 * @param taskId - Task id embedded into the self-verification URLs / タスクID
 * @param language - Output language / 出力言語
 * @returns Constraints text / 制約ブロックの本文
 */
export function buildImplementerConstraints(taskId: number, language: 'ja' | 'en'): string {
  if (language === 'ja') {
    return (
      '## 実装者の責務 (厳守)\n' +
      '- あなたの仕事はコード変更だけです。**verify.md / research.md / plan.md は絶対に保存しないでください。**\n' +
      // NOTE: Task 1743 — filing a concern is listed as allowed; otherwise this ban reads as forbidding the edge-case rule below.
      '- `curl` / `Invoke-RestMethod` / `wget` によるワークフロー API の呼び出しは、下記の**自己検証 API**（と、ラピへの質問 `POST/GET /workflow/tasks/:id/ask-rapi`、ラピの答えが得られずユーザー判断が必要な場合の question.md 保存、端のケースの懸念の起票 `POST /concerns`）を除き禁じます。最終検証は次フェーズの verifier ロールが行います。\n' +
      '- 同様に `PUT /tasks/:id/status` などタスクステータスを変更する API も呼ばないでください。状態遷移は Rapitas 側が自動で行います。\n' +
      '- ワークフロー API の保存系を叩いても **400 で拒否されます** (status guard)。回避策の探索はせず、コード変更が終わったらそこで終了してください。\n' +
      `- **完了前の自己検証（必須・ジョブ起動＋GETポーリング）**: コード変更が完了したと判断したら、終了する前に \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/run-verification\` を実行してください。このAPIは即座に \`{"runId":"...","status":"running","pollUrl":"..."}\` を返し、実際のlint/型/テストゲートはサーバー側で非同期に実行されます。\n` +
      '- **結果の取得（GETポーリング、POSTの再送は禁止）**: 応答の `pollUrl`（`GET http://127.0.0.1:3001<pollUrl>?waitSeconds=90`）を、`curl -s --max-time 110 "http://127.0.0.1:3001<pollUrl>?waitSeconds=90"` の1回のコマンドで呼んで取得してください。サーバーが終わるまで最大90秒待ってから答えます。`status:"running"` が返ったら同じ GET をもう一度呼びます（待ちの合計は最大900秒）。コマンドが時間切れで中断されたら、POST は送らず同じ GET をもう一度呼んでください。`status:"completed"` になったら `ok`/`unverifiable`/`checks`/`markdown` を確認し、`"ok":false` なら内容を修正して再度POSTから実行（最大3回）。`status:"failed"` ならエラー内容を確認して修正してください。900秒たっても `running` のまま、または `status:"interrupted"`（前回ジョブがサーバー再起動等で中断）の場合は、検証を「未確定」として最終サマリに記録し終了してください。**同一taskIdへ`run-verification`をPOSTで繰り返し送る行為・接続断のたびに新しい検証を起動する行為は禁止**です（実行中のジョブがあれば同じ `runId` を返すだけで新規ジョブは起動されません）。最初のPOSTの応答自体を受け取れなかった場合は `GET http://127.0.0.1:3001/workflow/tasks/${taskId}/run-verification/latest` で直近のジョブを取得してください（これも新規検証は起動しません）。応答は標準出力でそのまま読めるので、ファイルへのリダイレクトは不要です（`../` を含む親ディレクトリや絶対パスへ書き出さない）。どうしてもファイルが要る場合は、cwd 直下の `.wf-verify-<runId>.json` に限ってください。このファイルは、`status` が `completed`/`failed`/`interrupted` のいずれかに確定するまではそのファイルを削除しないでください。最終サマリには使用した `runId` を必ず記載してください。\n'.replace(
        '${taskId}',
        String(taskId),
      ) +
      FOREGROUND_WAIT_RULE_JA +
      FAILED_CHECKS_RULE_JA +
      selfCheckRuleJa(taskId) +
      askRapiRuleJa(taskId) +
      verificationEvidencePrompt('ja') +
      shellExitCodeSafetyRule('ja') +
      implementerSelfCheckPrompt('ja') +
      '- **受入基準の自己照合（完了宣言の条件）**: 自己検証の応答に `acceptance=NG` が含まれる場合、差分が受入基準に対応していない（または受入基準・タスク本文と無関係な差分である）可能性が高い。各受入基準に「この差分のどのファイル/変更が満たすか」を対応付けて確認し、対応付けられない基準が1つでも残る間は完了を宣言せず、差分を修正して自己検証を再実行してください。機械照合の誤検出（対応済みなのに NG）と判断した場合のみ、どの変更がどの基準を満たすかを最終サマリで明示した上で終了してよい。同様に `coverage=NG`（ソース変更にテスト非同伴）も、テストを追加してから完了してください。\n' +
      '- **plan.md チェックリストの全件照合（完了宣言の条件、差し戻し最多要因）**: plan.md がある場合、終了前にチェックリストの各項目（特に「テスト」「統合テスト」「〜のテストを追加」の項目）を1つずつ「実装済み / 未実施」で照合し、**未実施が1件でも残る間は終了しない**でください。検証者は未実施の計画項目が1件でも残れば `⚠️ 一部失敗` で差し戻します（2026-09-14〜20 の差し戻し 96 件の大半がこれです）。計画項目が不可能・不適切だと判断した場合は黙って省略せず、question.md で計画の改訂を求めてください（計画の改訂はラピが答えない種類なので、ラピには聞きません）。最終サマリに「plan チェックリスト照合: N/N 実装済み」の1行を必ず含めてください。\n' +
      edgeCaseRuleJa(taskId) +
      '- 実装が完了したら、変更内容のサマリ (どのファイルを何のために変えたか) を最後のメッセージに残して終了してください。Rapitas が後段で verify.md を自動生成します。\n' +
      testScope.TEST_SCOPE_RULE_IMPLEMENTER_JA +
      '- **純粋関数・ユーティリティを単体で試したい場合、アドホックな検証スクリプトではなく既存/新規の `*.test.ts` を使ってください**: worktree内で `mkdir`/`cat > ...<<EOF` 等によるアドホックな検証スクリプトの作成や、それに伴うパッケージインストールの試行は禁止します。既存の `*.test.ts` に対象関数を直接importするテストが無いか確認し、無ければ最小限の `*.test.ts` を新規作成して `bun test --isolate <1ファイル>` で検証してください。\n' +
      PRIMARY_CHECKOUT_GUIDANCE.ja.trimEnd()
    );
  }
  return (
    '## Implementer Constraints (strict)\n' +
    '- Your job is code changes ONLY. **DO NOT save verify.md / research.md / plan.md.**\n' +
    // NOTE: Task 1743 — same exception as the Japanese text, for the same reason.
    '- Calling the workflow API via `curl` / `Invoke-RestMethod` / `wget` is forbidden except for the self-verification API below (and asking Rapi via `POST/GET /workflow/tasks/:id/ask-rapi`, saving question.md when no answer comes from Rapi and a user decision is required, and filing edge-case concerns via `POST /concerns`). Final verification is performed by the verifier role in the next phase.\n' +
    '- DO NOT call `PUT /tasks/:id/status` or any task-status mutation API. State transitions are managed by Rapitas.\n' +
    '- Save-type workflow API calls will return 400 if you try (status guard). Do not search for workarounds — finish when code changes are done.\n' +
    `- **Self-verification before finishing (REQUIRED — job launch + GET polling)**: once you judge the code changes complete, run \`curl -s --max-time 30 -X POST http://127.0.0.1:3001/workflow/tasks/${taskId}/run-verification\` before exiting. This API returns immediately with \`{"runId":"...","status":"running","pollUrl":"..."}\`; the actual lint/type/test gate runs asynchronously on the server.\n` +
    '- **Retrieving the result (GET polling — do NOT re-send the POST)**: poll the response\'s `pollUrl` (`GET http://127.0.0.1:3001<pollUrl>?waitSeconds=90`) with one command, `curl -s --max-time 110 "http://127.0.0.1:3001<pollUrl>?waitSeconds=90"`. The server holds the answer for up to 90 seconds until the job ends. When `status:"running"` comes back, call the same GET again (900 seconds in total). If the command is cut off by a timeout, do NOT send the POST — call the same GET again. Once `status:"completed"`, check `ok`/`unverifiable`/`checks`/`markdown`; if `"ok":false`, fix the issues and re-run from POST (up to 3 times). If `status:"failed"`, inspect the error and fix it. If it is still `running` after 900 seconds, or `status:"interrupted"` (the previous job was interrupted by e.g. a server restart), record verification as unconfirmed in your final summary and exit. **Repeatedly POSTing `run-verification` for the same taskId, or starting a new verification on every disconnect, is FORBIDDEN** — a running job returns the SAME `runId` and no new job is started. If the initial POST response itself was never received, use `GET http://127.0.0.1:3001/workflow/tasks/${taskId}/run-verification/latest` to fetch the most recent job (this also never starts a new one). The response is readable directly from stdout, so no redirect to a file is needed (never write it to a parent directory path containing `../` or to an absolute path). If you really need a file, use only `.wf-verify-<runId>.json` directly in the current directory, and do NOT delete it until `status` resolves to one of `completed`/`failed`/`interrupted`. Always record the `runId` you used in your final summary.\n'.replace(
      '${taskId}',
      String(taskId),
    ) +
    FOREGROUND_WAIT_RULE_EN +
    FAILED_CHECKS_RULE_EN +
    selfCheckRuleEn(taskId) +
    askRapiRuleEn(taskId) +
    verificationEvidencePrompt('en') +
    shellExitCodeSafetyRule('en') +
    implementerSelfCheckPrompt('en') +
    '- **Reconcile every plan.md checklist item before finishing (the most common cause of repair bounces)**: when plan.md exists, go through each checklist item — especially test / integration-test / "add tests for …" items — and mark it done or not done. **Do not finish while any item is not done**: the verifier returns `⚠️ Partial` for a single unfinished plan item (most of the 96 bounces in the week to 2026-09-20). If an item is impossible or wrong, do not skip it silently — request a plan revision via question.md (Rapi does not answer plan revisions, so do not ask Rapi for this). End your final summary with one line: "plan checklist: N/N done".\n' +
    edgeCaseRuleEn(taskId) +
    '- Once implementation is done, leave a short summary (which files changed and why) as your final message and exit. Rapitas auto-generates verify.md downstream.\n' +
    testScope.TEST_SCOPE_RULE_IMPLEMENTER_EN +
    '- **To try out a pure function or utility in isolation, use an existing or new `*.test.ts` file — never an ad-hoc script**: do not create ad-hoc verification scripts (`mkdir`/heredoc) or attempt package installs inside the worktree for this. Check whether an existing `*.test.ts` already imports the target function directly; if not, add a minimal `*.test.ts` and verify with `bun test --isolate <file>`.\n' +
    PRIMARY_CHECKOUT_GUIDANCE.en.trimEnd()
  );
}
