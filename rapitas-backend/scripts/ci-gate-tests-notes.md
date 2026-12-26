# CI ゲートスイートの登録の経緯

`ci-gate-tests.txt` から移したルールと注記。見出しは、注記が付いていた直後の行のパス。

## `tests/debug-log-analyzer.test.ts`

CI ゲートスイート — テストマニフェスト

このファイルに記載されたテストのみが `bun run test:ci` で実行される。
1 行 1 ファイル（rapitas-backend/ からの相対パス）。
'#' 始まりはコメント、空行は無視される。

ルール

- このリストは唯一の情報源 (single source of truth) である。
  .github/workflows/test-lint.yml の test-backend ジョブはこのファイルを参照する。
- 追加前に `bun run test:ci` でローカルグリーンを確認してから追記すること。
- 削除する場合はコメントアウトし、懸念バックログへ起票してから除外すること。
- ゲートスイートの拡張は TESTING_POLICY.md の「ゲート昇格パス」に従うこと。

ゲートスイート（初期値 = test-backend 移行時の 10 ファイル）

## `config/cache-ttl.test.ts`

Coverage-floor drift closure (2026-07-22): existing test files for
production modules the gate was already measuring coverage against, but
never ran — see TESTING_POLICY.md §6 for the promotion path this follows.

## `services/github/owner-repo.test.ts`

New tests written 2026-07-22 to close remaining function-coverage gap

## `services/tenancy/owned-models.test.ts`

テナンシー（#1255）
この層のテストは1件もゲートに入っておらず、stage 1/2/3 はいずれも
必須ゲートがテナンシーを1度も実行しないままマージされた。
ドリフト検出はマニフェストに書かれたファイルの存在だけを見るので、
層ごと欠けていても気付けない。
統合テスト3件 (workspace-scoping / workspace-request / workspace-backfill)
はここに置けない: このゲートのジョブは postgres クライアントしか生成せず、
3件はいずれも generated/prisma-sqlite を読む。sqlite-compat-tests.txt 側に置く。

## `services/usage-budget/usage-budget-schema-drift.test.ts`

スキーマのリテラルを固定しているドリフトテスト2件。どちらもゲート外で、
usage-budget 側は @@unique([budgetId, themeId]) をそのまま固定していたため
本変更で赤になり、気付いたのは advisory の Full Suite だった。
.prisma を読むだけなので本番コードを import せず、カバレッジ床に影響しない。

## `routes/system/auth/google-oauth.test.ts`

ユニーク制約を変えて壊れた「呼び出し元」のテスト16件は、意図的にここへ
入れていない。入れると Test Backend が measure する母数が広がり、行
64.92%→42.16% / 関数 48.73%→47.09% とカバレッジ床（関数50%）を割る。
正しさのゲートを床の失敗と引き換えにはしない。
代わりに上の prisma-unique-writes.test.ts が原因側を静的に捕まえる
（CI の tsc が報告した10件と完全一致することを確認済み）。
症状側（71件の実行時失敗）を捕まえたのは advisory の Full Suite だけで、
これはマージをブロックしない。マニフェストは全1375件中180件しか指しておらず、
必須ゲートを広げるにはカバレッジ床の引き上げ計画と併せる必要がある。

Googleログイン: 未設定時の拒否と、コールバックでのワークスペース付与。
このフローは従来テストが1件も無く、ワークスペースを作らないまま
セッションを発行していた（＝全ワークスペースのデータが見える）。

## `services/scheduling/calendar-slot/token-store.test.ts`

カレンダー連携のアカウント分離。資格情報はキーチェーンの固定1キーに入って
いたため、誰か1人が連携すると全アカウントがそのカレンダーを読んでいた。
OAuthコールバックには SameSite=Strict でセッションCookieが届かないので、
どのワークスペースの連携かは state で運ぶ必要がある（ここを間違えると
他人のワークスペースにトークンが入る）。

## `config/frontend-url.test.ts`

コールバック後の戻り先URL。既定が localhost だと、Cookie は 127.0.0.1 の
ホストに紐づくうえ SameSite=Strict がポートを無視してホストで比較するため、
Googleから戻った直後の画面がCookieを送らず「ログイン済みなのにゲスト」になる。

## `services/core/password-reset.test.ts`

パスワードリセット（オーナー復旧手段）。ログインがデータの見え方を決める
ようになった結果、パスワードを失ったオーナーは自分のデータを失う。
SQL が静かに何もしない事故（列名の打ち間違い）を実DBで捕まえる。

## `services/memory/hypothesis-service.ledger-scope.test.ts`

仮説台帳（#1321: 集計が forgettingStage=active 限定で supported を 0 と報告していた）

## `routes/tasks/attachment-serving.test.ts`

添付ファイル配信のセキュリティ（inline 実行・認可・symlink 迂回）

## `routes/system/url-fetch-guard.test.ts`

外部URL取得のSSRF対策（アドレス方針・リダイレクト再検査・本文上限）

## `services/task/task-deletion.test.ts`

書き込み経路の整合性（#1330: 一括削除の保護迂回・ラベル全消失）
NOTE: The two UNIT files only. Adding the route-level tests
(batch-v2 / tasks.subtask-admin / stop-route) pulled their whole route
modules into the coverage denominator and took functions from 51.5% to
46.9%, under the 50% floor — ADR-0002 says add tests, never lower the floor,
and covering those 600-line routes is its own task. The logic these fixes
introduced lives in the two modules below and is fully covered here; the
route wiring is still tested, just outside the gate.

## `config/cors-options.test.ts`

CORS 方針（#1336）
exposeHeaders は「間違っていても何も起きない」設定。漏れるとフロント(:3000)は
:3001 の応答ヘッダを読めず、依存機能(X-Server-Cursor)が静かに無効化される。
CSRF ガード(middleware/local-auth.ts)が持っていた許可オリジンの複製も
この resolver に寄せたので、空文字 CORS_ORIGIN の扱いの差分もここで固定する。

## `scripts/check-toolchain-drift.test.ts`

ツールチェーン固定のドリフト検出（#1340 step 1）
チェック自身が「走っているが何も測っていない」側に落ちないよう、捕まえるべき
もの（latest・メジャーのみ・matrix宣言の古い版）と見逃すべきもの（${{ }} 式・
コメント）の両方を固定する。

## `utils/common/id-validation.test.ts`

id の厳密検証（#1335 レビュー: parseInt は 5abc を 5 として扱っていた）
db-helpers.parseId は 37 箇所から使われており、そのテストは 42abc -> 42 を
「意図した挙動」として固定していた。弾くべき入力と通すべき入力の両方を置く。

## eslint-rules/require-validated-id-param.test.mjs

変更操作のid検証ルール（#1349）
parseInt は読めない文字で止まるため、/tasks/5abc が行5に届いていた。実機で
再現済み: POST /tasks/1475abc/stop-execution が 200 を返し、行1475の
ステータスを todo に戻し executionGenerationId を 0→1 にした。
変更操作(POST/PATCH/PUT/DELETE)の全106箇所が移行を終えたので、未移行ファイルの
ratchet 一覧(id-param-migration-baseline)は撤去した。空の一覧に対するテストは
自明に通るだけで何も測らない。GET を対象に広げるときは同じ形で作り直す。

## `tests/config/sqlite-boot-order.test.ts`

Issue #1000: the entrypoint must finish the desktop SQLite init before loading the
server graph; a query at import time corrupted Prisma's view of the WAL.

## `services/system/user-database/user-database-url.test.ts`

Issue #1285: a user's own PostgreSQL database. The integration test creates and
initializes a throwaway database on the job's PostgreSQL service — the only
place the generated DDL is applied for real before a user runs it.

## `services/workflow/quality-gates-definition.test.ts`

Issue #1410: the auto-merge reads its blocking checks from
.github/quality-gates.json and must merge nothing (fail closed) when that file cannot be read.

## `services/workflow/auto-merge-checks.test.ts`

Reads .github/quality-gates.json, so a reclassification there can break it
without touching this file — the changed-tests gate would never pick it up.
Only the advisory full suite caught that on #1415.

## `services/workflow/pre-pr-base-sync-caches.test.ts`

Stale Next.js output in a task worktree timed out the re-verify and failed the
pre-push typecheck (tasks 1801/1654); the pre-PR base sync must clear it.

## `services/workflow/verify-post-save-wait.test.ts`

Task 1803: waiting after the verify.md save is not counted to the phase limit.

## `services/workflow/code-scanning/code-scanning-alerts.test.ts`

Task 1611: CodeQL alert reading and the scope rules of its CI repair

## `services/agents/verification/test-timing/test-file-timing.test.ts`

Task 1722: per-file times of a timed-out test run reach the test check

## `utils/common/keyring-guard.test.ts`

Task 1787: no OS keyring call once Linux descriptor numbers reach select()'s limit

## eslint-rules/no-direct-blocked-write.test.mjs

Task 1671: only the reasoned hold writer may store status=blocked

## `services/assistant/lessons-source.test.ts`

Task 1795: reads the real supervisor lesson document, so a removed heading or a
document over the size bound stops here instead of only in the advisory suite

## `services/assistant/capabilities.decisions.test.ts`

Task 1782: no code of ラピ reaches a human-only decision route or sends its header

## `services/workflow/auto-run/parallel/solo-drain/__tests__/solo-drain.startable.test.ts`

Task 1809: a task that cannot start alone is never waited for, and why is recorded

## `services/assistant/preferences/preference-budget.test.ts`

Task 1802: confirmed preferences stay inside their prompt budget. The real
SQLite tests of the same feature load generated/prisma-sqlite, which this job
does not generate, so they are listed in sqlite-compat-tests.txt

## `services/workflow/boundary-conditions-table.test.ts`

Task 1825: the plan's 境界条件 table — reading it and the prompts built from it.

## `services/workflow/auto-run/manifest-merge.git.test.ts`

Task 1813: gate lists keep both lines when two tasks append side by side (real git).

## `services/assistant/preferences/preference-candidates.test.ts`

Task 1806: what may become a preference candidate, how a draft's end is judged,
and where the proposal is stored. None touches a real database.

## `routes/workflow/workflow-auto-commit-publish-guard.parallel-merge.test.ts`

Task 1704: this ordering test failed from 11/28 in the advisory full suite only,
because no required gate ran it. The second file covers the pretest:ci check that
now rejects new test files no gate runs.

## `services/workflow/auto-run/auto-run-selection.aging.test.ts`

Task 1820: priority aging of a waiting urgent/high task (head, companion, selection reuse).

## `services/workflow/conflict-resolution/classify.test.ts`

Task 1821: conflict file typing and the record kept on the PR-not-created hold

## `services/workflow/workflow-stage-timing.test.ts`

Task 1824: a hung preparation stage frees its runner/ledger/lock claims and requeues the item.

## `services/agents/keyed-retry-queue.entry.test.ts`

task 1834: retry queue bounds and session sweep throttle

## `services/workflow/auto-run/task-execution-sessions.test.ts`

Supervisor 2026-12-07: hang-backstop execution reads through the sessionId index

## `services/agents/verification/ci-only-checks/unlisted-tests-check.test.ts`

Task 1836: unregistered / misplaced tests caught by self-verify.

## `services/agents/session-cost-sweep.test-helpers.test.ts`

Supervisor 2026-12-07: the sweep test helper's wait has a deadline

## `services/agents/verification/runtime-smoke/runtime-scope.test.ts`

Supervisor 2026-12-07: skip the runtime smoke when no change reaches the launched app

## `services/workflow/auto-run/parallel/__tests__/no-repo-change.test.ts`

Task 1830: a plan declaring no repository change is not held by the parallel judgements

## `services/workflow/conflict-resolution/conflict-reentry.test.ts`

Task 1897: which stop row makes a retry re-enter at conflict resolution, and when the prompt section ends

## `services/workflow/conflict-resolution/conflict-reentry.git.test.ts`

Task 1897: the merge-tree conflict probe against real git repositories

## `routes/tasks/task-retry-handler.conflict-reentry.test.ts`

Task 1897: task 1581's history through retryTask resumes with the implementer, not the verifier

## `services/agents/process-snapshot/reader-stats-log.test.ts`

Task 1840: periodic log of process-table reader launches and timeouts

## `services/workflow/auto-run/parallel/recheck/__tests__/recheck-hold.elapsed.test.ts`

Task 1831: a continuing parallel re-check hold is logged every five minutes

## `services/scheduling/auto-restart-merged-code/aux-children.test.ts`

A restart no longer waits on an aux CLI child older than the longest aux call

## `services/memory/timeline.test.ts`

Task 2077: appendEvent retries a P1008 once, so a transient SQLite lock wait no longer drops a timeline record

## `routes/tasks/task-retry-handler.non-convergence.test.ts`

Task 2290: a retry after a repair-loop cutoff resumes with the implementer and hands it the last finding

## `services/assistant/status/status-intent.auto-run.test.ts`

nav85: 「自動実行の状況は？」を status の running に当てる規則と、同じ語を含む操作・起票・番号つき・CI・質問の文の競合ケース。
既存の `status-intent.test.ts` は据え置きリスト（ci-gate-unlisted-baseline.txt）にあり、どのゲートも実行しないため、新しい規則のテストは別ファイルにしてここへ登録した。
import は status-intent.ts と url-extraction だけの純関数なので、カバレッジの床への影響は小さい。
