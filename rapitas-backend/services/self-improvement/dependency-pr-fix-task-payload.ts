/**
 * dependency-pr-fix-task-payload
 *
 * Shapes one failing Dependabot PR into the task fields the workflow reads
 * (title, marker line, goals, constraints, acceptance criteria).
 * Not responsible for deciding whether to file or for creating the task.
 */
import type { CreateTaskInput } from '../task/task-mutation.types';
import { TITLE_PREFIX, formatMarker, type PlannedFiling } from './dependency-pr-fix-tasks';

/** Fields this planner sets; every array is non-empty (an empty one stalls intake). */
export type DependencyPrTaskPayload = CreateTaskInput & {
  description: string;
  goals: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  themeId: number;
};

/**
 * Builds the task for one failing PR.
 *
 * NOTE: The PR title is not copied into the body — an autonomous agent follows
 * this text, and the title is written by a third party. Only the number, URL
 * and check names (from our own gate file) are used.
 *
 * @param filing - The PR and its failed check names / PR と落ちた検査名
 * @param themeId - Theme that receives the task / 起票先テーマ
 * @returns Fields for createTask / createTask 用のフィールド
 */
export function buildDependencyPrTaskPayload(
  filing: PlannedFiling,
  themeId: number,
): DependencyPrTaskPayload {
  const { pr, failedChecks } = filing;
  const checks = failedChecks.map((c) => `- ${c}`);
  const description = [
    formatMarker(pr.number),
    '',
    `Dependabot の PR #${pr.number} は、必須の検査が失敗で確定したため自動マージされず、開いたまま残っている。`,
    `PR: ${pr.url}`,
    '落ちた検査:',
    ...checks,
    '',
    'ログの読み方:',
    `- \`gh pr checks ${pr.number}\` で失敗した検査と run の URL を確かめる。`,
    '- `gh run view <run-id> --log-failed` で失敗したステップのログだけを読む。',
    '- 原因が依存の更新そのもの（API の変更、型の不一致）か、基点側の既存の失敗かを先に切り分ける。',
  ].join('\n');

  return {
    title: `${TITLE_PREFIX} #${pr.number} の失敗した検査（${failedChecks.join('、')}）を直す`,
    description,
    themeId,
    priority: 'medium',
    goals: [`依存 PR #${pr.number} の必須の検査が通り、自動マージできる状態にする`],
    constraints: [
      '依存の版は変えずコード側を直す。更新前の版へ戻さない。別の版へ変えて不具合を避けることもしない（版を決めるのは Dependabot の PR）。',
      'PR を閉じない。Dependabot のブランチへ push しない（直しは別のブランチと PR で行う）。',
      'worktree で install を実行しない（npm / bun / pnpm の install、ci、--frozen-lockfile を含む）。ロックファイルの更新方法が無ければ、質問で止める。',
      '落ちた検査を弱めたり、スキップしたりして通さない。',
      `PR の本文に \`Refs #${pr.number}\` を書く。`,
    ],
    acceptanceCriteria: [
      `差分が、PR #${pr.number} で落ちた検査（${failedChecks.join('、')}）の原因を直している`,
      `差分が依存の版（package.json とロックファイルの版）を変えず、PR #${pr.number} が上げた版のままで検査が通る`,
      '差分に、修正を確かめるテストまたは検査の変更が含まれる（変更できない根拠がある場合は verify.md に書く）',
    ],
  };
}
