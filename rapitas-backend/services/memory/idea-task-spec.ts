/**
 * IdeaTaskSpec
 *
 * The goals / constraints / completion criteria a machine-filed task gets at
 * filing time on the paths that used to leave them empty: an auto-promoted
 * idea, a plan-growth carve-out and an auto-split child with no parent
 * constraints. NOT responsible for concerns (see concern-task-spec*.ts).
 *
 * NOTE: A task filed with these three empty stops at the intake question
 * (missing: goals / constraints / acceptanceCriteria), and a protected-path
 * task then waits for a person (task 1957, from 1912).
 */
import type { ConcernTaskSpec } from './concern-task-spec';
import { FILE_SIZE, NARROW_TESTS, NO_FIX_NEEDED, generalSpec } from './concern-task-spec-fallback';

/** Constraints for a split child whose parent gave none. */
export const DEFAULT_SPLIT_CONSTRAINTS: string[] = [
  '割り当てられた範囲だけを直す（最小の変更）。他の部分の範囲に手を出さない',
  '既存の挙動・出力を変えない。検査やテストを緩めて通さない',
  FILE_SIZE,
];

/** Constraints shared by the idea and carve-out specs. */
const COMMON_CONSTRAINTS = [
  '範囲は題名と本文に書かれたものだけ（最小の変更）。関係のない整理や作り直しをしない',
  '既存の挙動・出力を変えない。検査やテストを緩めて通さない',
  FILE_SIZE,
];

/**
 * The spec for an idea promoted from the idea box.
 *
 * @param idea - The idea / アイデア
 * @returns Description plus non-empty goals, constraints and criteria / 本文と3項目の仕様
 */
export function ideaTaskSpec(idea: { id: number; title: string; content: string }) {
  return {
    description: [idea.content, '', `アイデアボックスから自動起票 (idea #${idea.id})`].join('\n'),
    goals: [`アイデア「${idea.title}」の効果が実際に得られる最小の変更を入れる`],
    constraints: COMMON_CONSTRAINTS,
    acceptanceCriteria: [
      'アイデアの効果が得られることを示すテストが差分にあり、直す前は落ちて直したあとは通る',
      NARROW_TESTS,
      FILE_SIZE,
      NO_FIX_NEEDED,
    ],
  };
}

/**
 * The spec for the follow-up that carries a plan's grown scope.
 *
 * NOTE: Goals name only the task number and the files, never the parent's
 * title, so intake does not read the parent's text for other parts' criteria.
 *
 * @param taskId - The task whose plan grew / 計画が増えた元のタスク
 * @param files - The files carved out / 切り出したファイル
 * @returns Goals and constraints (criteria are added by the caller) / 目的と制約
 */
export function carveOutSpec(taskId: number, files: string[]) {
  return {
    goals: [
      `元のタスク #${taskId} の計画で増えた範囲（${files.join('、')}）を、独立して完了させる`,
    ],
    constraints: COMMON_CONSTRAINTS,
  };
}

/**
 * The spec an auto-promotion offers a concern that has no origin template.
 *
 * NOTE: A user concern has no origin template, so promoting it unaided files it
 * empty. convertConcernToTask uses the offer only when the origin has no spec of
 * its own, so offering it when the read failed (concern null) is safe; the
 * manual conversion path offers nothing and stays as it was (task 1957).
 *
 * @param concern - The concern as read, or null when the read failed / 読み取った懸念（失敗時は null）
 * @returns Argument list: the generic spec for `user` or an unread concern, else empty so the
 *   call keeps its one-argument shape / 追加引数
 */
export function userConcernSpec(
  concern: { source?: string | null } | null,
): [ConcernTaskSpec] | [] {
  return concern == null || concern.source === 'user' ? [generalSpec()] : [];
}
