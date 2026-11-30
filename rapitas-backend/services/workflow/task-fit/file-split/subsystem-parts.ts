/**
 * subsystem-parts
 *
 * The size limits and the parts of a split made from the declared files alone
 * (#1632), for a task whose purposes cannot be read. Pure.
 */
import {
  isProductFile,
  normalizeFitPath,
  subsystemOf,
  TASK_FIT_HARD_FILE_LIMIT,
  TASK_FIT_SUBSYSTEM_LIMIT,
  type FitPurpose,
  type TaskFitMetrics,
} from '../auto-split/task-fit-measure';
import { buildSplitParts, type SplitPart } from '../auto-split/task-fit-split-parts';

type Size = Pick<TaskFitMetrics, 'fileCount' | 'subsystemCount'>;

/**
 * Which limits the measures cross.
 *
 * @param metrics - File and subsystem counts / ファイル数とサブシステム数
 * @returns Reason codes; empty when within both limits / 理由コード
 */
export function fileSplitReasons(metrics: Size): string[] {
  return [
    ...(metrics.fileCount > TASK_FIT_HARD_FILE_LIMIT ? ['over_hard_limit'] : []),
    ...(metrics.subsystemCount >= TASK_FIT_SUBSYSTEM_LIMIT ? ['subsystem_limit'] : []),
  ];
}

/** Input to {@link buildSubsystemParts}. */
export interface SubsystemPartsInput {
  taskId: number;
  title: string;
  files: string[];
  /** The task's criteria now; part 1 keeps all of them. */
  criteria: string[];
}

/**
 * One part per product subsystem, in the order the files first name it, each
 * waiting for the one before. Part 1 takes no criterion of its own, so every
 * original criterion stays in it as a leftover.
 *
 * @param input - Task and its declared files / タスクと宣言ファイル
 * @returns Parts; fewer than two means the files cannot be split / 部（2未満は分割不可）
 */
export function buildSubsystemParts(input: SubsystemPartsInput): SplitPart[] {
  const files = [...new Set(input.files.map(normalizeFitPath).filter(Boolean))];
  const subsystems = [...new Set(files.filter(isProductFile).map(subsystemOf))];
  const original = input.criteria.join(' / ') || 'なし';
  const purposes: FitPurpose[] = subsystems.map((subsystem, i) => {
    // Tests, docs and messages go with their subsystem; the rest stay in part 1.
    const own = files.filter((f) => subsystemOf(f) === subsystem);
    return {
      id: `files-${i + 1}`,
      title: `${input.title}（${i + 1}部目: ${subsystem}）`,
      scope:
        i === 0
          ? `${subsystem} の変更と、元の完了条件の全件`
          : `${own.join('、')} の変更。参考（元の完了条件。担当外の部分は対象外）: ${original}`,
      files: own,
      acceptanceCriteria:
        i === 0
          ? []
          : [
              `担当ファイル（${own.join('、')}）の範囲で、分割元 #${input.taskId} の完了条件のうち担当ファイルに当たる部分を満たす`,
            ],
      dependsOn: i === 0 ? [] : [`files-${i}`],
    };
  });
  return buildSplitParts(
    { plannedFiles: files, purposes },
    purposes.map((p) => [p]),
  ).parts;
}
