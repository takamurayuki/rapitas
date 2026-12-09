/**
 * report-declaration
 *
 * The one judgement of "this task's deliverable is a report, so the repository
 * must not change" (task 1866): the `Task.deliverable` declaration combined with
 * the worktree's diff. Every check that assumes a code change reads this verdict
 * instead of guessing from plan text. Not responsible for what each consumer
 * does with the verdict.
 *
 * NOTE: Only `exempt` relaxes a check. Anything that cannot be read ends in
 * `not_declared` or `unknown`, which leave every check as it was.
 *
 * NOTE: The database and the git reader are imported lazily. Modules that only
 * read the declaration (fingerprint, completion gate, agent prep) would
 * otherwise load the whole command runner.
 */
import type {
  DiffState,
  readDiffState,
} from '../../agents/verification/check-catalog/no-change-checks';
import {
  MAX_DETAIL_CHARS,
  type VerificationCheck,
} from '../../agents/verification/verification-check-types';

/** What the declaration and the diff say together. */
export type ReportVerdict =
  | { kind: 'not_declared' }
  | { kind: 'exempt' }
  | { kind: 'violation'; files: string[] }
  | { kind: 'unknown' };

type DeclarationRow = { deliverable?: string | null; parentId?: number | null };
type ReadTask = (taskId: number) => Promise<DeclarationRow | null>;

/** Replaceable collaborators of resolveReportVerdict. */
export interface ReportVerdictDeps {
  readDeclared?: (taskId: number) => Promise<boolean>;
  run?: Parameters<typeof readDiffState>[2];
}

const readTaskRow: ReadTask = async (taskId) => {
  const { prisma } = await import('../../../config');
  return prisma.task.findUnique({
    where: { id: taskId },
    select: { deliverable: true, parentId: true },
  });
};

/**
 * Combine the declaration with the diff.
 *
 * @param declared - Whether the task declares a report / 報告の宣言があるか
 * @param diff - What git showed / git の読み取り結果
 * @returns The verdict / 判定
 */
export function judgeReportDeclaration(declared: boolean, diff: DiffState): ReportVerdict {
  if (!declared) return { kind: 'not_declared' };
  if (diff.state === 'empty') return { kind: 'exempt' };
  if (diff.state === 'changed') return { kind: 'violation', files: diff.files };
  return { kind: 'unknown' };
}

/**
 * Whether the task declares `deliverable: report`, inheriting the parent's value
 * when its own is unset (the same rule the goal anchor shows the agent).
 *
 * @param taskId - Task / タスクID
 * @param readTask - Row reader, replaceable for tests / 行の読み取り
 * @returns True only for a confirmed declaration / 宣言を確かめられたときだけ true
 */
export async function readReportDeclared(
  taskId: number | undefined,
  readTask: ReadTask = readTaskRow,
): Promise<boolean> {
  if (!taskId) return false;
  try {
    const row = await readTask(taskId);
    if (!row) return false;
    const parent = !row.deliverable && row.parentId ? await readTask(row.parentId) : null;
    return (row.deliverable ?? parent?.deliverable) === 'report';
  } catch {
    return false;
  }
}

/**
 * The verdict for a task's worktree. git is only started for a declared task.
 *
 * @param taskId - Task / タスクID
 * @param workdir - The task's worktree / worktree
 * @param preferredBaseBranch - Fork branch; `undefined` means "look it up" / 分岐元（undefined は解決する）
 * @param deps - Collaborators / 協調オブジェクト
 * @returns The verdict / 判定
 */
export async function resolveReportVerdict(
  taskId: number | undefined,
  workdir: string | null,
  preferredBaseBranch?: string | null,
  deps: ReportVerdictDeps = {},
): Promise<ReportVerdict> {
  if (!taskId || !workdir) return { kind: 'not_declared' };
  const readDeclared = deps.readDeclared ?? readReportDeclared;
  if (!(await readDeclared(taskId).catch(() => false))) return { kind: 'not_declared' };
  try {
    const base =
      preferredBaseBranch === undefined
        ? await (await import('../../task/task-resolver')).resolvePreferredBaseBranch(taskId)
        : preferredBaseBranch;
    const git = await import('../../agents/verification/check-catalog/no-change-checks');
    return judgeReportDeclaration(true, await git.readDiffState(workdir, base, deps.run));
  } catch {
    return { kind: 'unknown' };
  }
}

/**
 * The failed check of a declared report task that changed the repository.
 *
 * NOTE: Reuses the name `no-change` with `ok:false`; the claim reconciliation
 * only accepts the proof when `ok` is true, so it cannot be mistaken for one.
 *
 * @param files - Changed paths / 変更されたパス
 * @returns A failing check / 不合格の検査
 */
export function reportViolationCheck(files: string[]): VerificationCheck {
  return {
    name: 'no-change',
    ran: true,
    ok: false,
    errorCount: files.length,
    details: `deliverable=report but the repository changed:\n${files.join('\n')}`.slice(
      0,
      MAX_DETAIL_CHARS,
    ),
  };
}
