/**
 * ci-repair-guidance
 *
 * Fixed guidance text appended to the CI-repair feedback (verify.md block).
 * Not responsible for building the feedback itself (see ci-self-repair.ts).
 */

/**
 * Tells the ci_repair implementer where to reproduce CI and what never to touch.
 * NOTE: Added after task #907's ci_repair ran `git pull` + `db:prepare:sqlite` in the
 * primary checkout, killing the backend (task #996).
 */
export const CI_REPAIR_WORKTREE_GUIDANCE =
  '**CIの再現・修正は必ずこのタスクの worktree 内で行う。** primary checkout（メインのリポジトリ）へ `cd` したり `git -C <primary>` で参照したり（現在ブランチは cwd で `git branch --show-current`）、そこで `git pull` / `prisma` / `db:prepare` / `db:generate` を実行してはならない。backend プロセス（ポート3001）の停止・kill（Stop-Process / taskkill 等）も禁止。実行前フックが拒否し、インシデントとして記録される。起動したプロセスは自力で終了させず、PID・コマンド・起動理由を最終報告（verify に反映される）に記録する。' +
  '\n\n**判定には必須の検査だけを使う。** 必須は対象リポジトリの `.github/quality-gates.json` の `required` と `conditional` の項目（読めなければ全部を必須とみなす）。完了条件に対応しない必須でない検査の失敗は直す対象にせず、懸念として書く。ただし完了条件に対応する失敗は必須でない検査でも修正対象とし、全体判定と `overall` を失敗にする。この規則は非必須検査の免除より優先する。';
