/**
 * conflict-instruction
 *
 * Builds the instruction text of the "resolve PR conflicts" task. Not responsible for filing,
 * deduplicating or re-queueing that task (conflict-task.ts).
 */
import type { ConflictPrInfo } from './conflict-task';

/**
 * Compose the agent instruction that resolves a PR's merge conflicts on the PR branch.
 *
 * NOTE: Task 1939 — a file under `merge=union` in .gitattributes (e.g. ci-gate-tests.txt) is a
 * conflict to GitHub but merges cleanly with local git, so an agent that sees a clean merge
 * must still commit and push; stopping there left PR #2114 conflicting for 55 minutes.
 * NOTE: Task 2314 — a report quoting the exit code of a no-match search was judged a failure
 * by the wording check of verify.md, so the instruction asks for a match count instead.
 *
 * @param pr - The conflicting PR. / 競合中のPR
 * @returns The task description. / タスクの指示文
 */
export function buildConflictInstruction(pr: ConflictPrInfo): string {
  return [
    `PR #${pr.prNumber}「${pr.title}」のマージ競合を解消してください。`,
    `- マージ先(base): ${pr.baseBranch}`,
    `- PRブランチ(head): ${pr.headBranch}`,
    '',
    '手順:',
    `1. git fetch origin ${pr.baseBranch} ${pr.headBranch}`,
    `2. git checkout ${pr.headBranch}（無ければ git checkout -b ${pr.headBranch} origin/${pr.headBranch}）`,
    `3. git merge origin/${pr.baseBranch} を実行`,
    '4. 競合を両者の意図を保ちつつ解消し、競合マーカー(<<<<<<< など)を残さない',
    '5. 変更を commit',
    `6. git push origin ${pr.headBranch} でPRブランチを更新`,
    '7. 型検査と、変更ファイルを直接 import するテストを手元で実行し、通ったら終える',
    '',
    '.gitattributes の merge=union が効くファイル（例: rapitas-backend/scripts/ci-gate-tests.txt）だけが競合している場合:',
    '手元の git は union で自動合流し、競合マーカーも出ませんが、GitHub は union を使わないため競合と判定したままです。',
    `手順3で競合なしに合流しても「解消済み」と判断して終えず、必ずマージコミットを作り、git push origin ${pr.headBranch} まで行ってください。`,
    'push で CI がやり直され、GitHub 側の競合も解けます。合流後は追記行が別タスクのコメントの下に入っていないかだけ確かめてください。',
    '',
    'CI の結果は待たず、push と手元確認が済んだらそこで終えてください。',
    'push のあと sleep や gh pr view で CI・mergeable を繰り返し確認しないこと。',
    'CI の結果の確認とマージは自動マージの見張り（auto-merge-watcher）の役目です。',
    '',
    '重要: 解消は PR ブランチへの push で完結し、このタスクの worktree には差分が残らないため、',
    'verify.md に必ず「変更不要: 競合解消は PR ブランチへ push 済み」と明記してください',
    '（空diffで誤ブロックされるのを防ぐため）。新規 PR は作成不要です。',
    'verify.md では、一致が0件だった検索(grep など)の終了コードを書かず、件数で書いてください(例:「競合マーカーの一致: 0件」)。',
  ].join('\n');
}
