/**
 * security-alert-task-payload
 *
 * Shapes one open-alert group into the task fields the workflow reads
 * (title, marker line, goals, constraints, acceptance criteria).
 * Not responsible for deciding whether to file or for creating the task.
 */
import { LOCKFILE_UPDATE_WITHOUT_INSTALL } from '../memory/concern-task-spec-osv';
import type { CreateTaskInput } from '../task/task-mutation.types';
import { TITLE_PREFIX, formatMarker, type AlertGroup } from './security-alert-tasks';

/** Tracking issue every task references; it closes itself when the list empties. */
const TRACKING_ISSUE = 1948;

/** Fields this planner sets; every array is non-empty (an empty one stalls intake). */
export type SecurityTaskPayload = CreateTaskInput & {
  description: string;
  goals: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  themeId: number;
};

/**
 * Builds the task for one group.
 *
 * NOTE: Only identifier-like values (rule id, path, line, package, version) go
 * into the text — never the alert's message — because an autonomous agent
 * follows this text. `Refs`, not `Closes`: #1948 closes itself once the list
 * is empty.
 *
 * @param group - Open alerts sharing one key / 同じ鍵の開いているアラート
 * @param generation - 1, or 2 for the single reissue / 世代
 * @param themeId - Theme that receives the task / 起票先テーマ
 * @returns Fields for createTask / createTask 用のフィールド
 */
export function buildSecurityTaskPayload(
  group: AlertGroup,
  generation: 1 | 2,
  themeId: number,
): SecurityTaskPayload {
  const isDep = group.source === 'dependabot';
  const what = isDep
    ? `依存パッケージ ${group.label} の脆弱性（${group.locations[0] ?? ''}）`
    : `コード検査の警告 ${group.label}（${group.locations.length} 件）`;
  // NOTE: Every location is listed — a task that names only the first N leaves the rest unfixed.
  const listed = group.locations.map((l) => `- ${l}`);
  const description = [
    formatMarker(group.key, generation),
    '',
    `開いているセキュリティの警告を直す。深刻度: ${group.severity}。`,
    isDep
      ? `直る版: ${group.fixVersions.length > 0 ? group.fixVersions.join(', ') : '不明（GitHub の警告で確認する）'}`
      : '',
    `警告番号: ${group.alertNumbers.join(', ')}`,
    isDep ? '対象のマニフェスト:' : '対象のファイルと行:',
    ...listed,
    '',
    `PR の本文に \`Refs #${TRACKING_ISSUE}\` を書くこと（\`Closes\` は書かない。#${TRACKING_ISSUE} は一覧が空になると自動で閉じる）。`,
    generation === 2
      ? '前回のタスク完了から14日たっても警告が開いているため、1回だけ起票し直した。前回の修正が main に入ったか、警告の対象が残っていないかを先に確かめる。'
      : '',
  ]
    .filter((line, i, all) => line !== '' || all[i - 1] !== '')
    .join('\n');

  const constraints = [
    `PR の本文に Refs #${TRACKING_ISSUE} を書く。Closes は書かない。`,
    '警告を理由なく却下（dismiss）しない。誤検出と判断したら、根拠を verify.md に書いて人に諮る。',
    '対象は警告に挙げた範囲に限る。無関係な変更を混ぜない。',
    ...(isDep
      ? [
          'worktree で install を実行しない（npm / bun / pnpm の install、ci、--frozen-lockfile を含む）。',
          LOCKFILE_UPDATE_WITHOUT_INSTALL,
        ]
      : []),
  ];

  return {
    title: `${TITLE_PREFIX} ${what}を直す`,
    description,
    themeId,
    priority: group.severity === 'critical' || group.severity === 'high' ? 'high' : 'medium',
    goals: [`${what}の警告が GitHub 上で閉じる状態にする`],
    constraints,
    acceptanceCriteria: [
      isDep
        ? `差分が ${group.label} を直る版以上に上げ、ロックファイルに反映している`
        : // NOTE: CodeQL re-analysis runs only in CI, so the criterion names what an agent can check at work time.
          `差分が、警告の対象の各行（説明に挙げたファイル:行）にある ${group.label} の原因を取り除いている。確かめるのは該当行の差分と、変更したファイルのテストが通ること。CodeQL の再解析は CI での確認事項として verify.md に書く`,
      '差分に、修正を確かめるテストまたは検査の変更が含まれる（変更できない根拠がある場合は verify.md に書く）',
      ...(isDep
        ? []
        : [
            '警告の対象の行が現在のコードで既に直っている（原因の式が無い）と分かった場合は、確かめたファイル・行を verify.md に書き、その行は直す対象なしとして扱う',
          ]),
    ],
  };
}
