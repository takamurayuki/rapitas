/**
 * entry-point-deps
 *
 * Types and production collaborators (DB, git, runner) of the production-entry
 * check (task 1902). Not responsible for deciding anything about a row.
 *
 * NOTE: Static imports stay pure on purpose — the postprocess tests mock
 * `config`, and every DB module is loaded lazily.
 */
import { readFile } from 'node:fs/promises';
import type { EntryPointRow } from '../entry-point-table';

/** WorkflowTransition cause of a return to the implementer. */
export const ENTRY_POINT_HOLD_CAUSE = 'entry_point_hold';

/** `stop` keeps the verifier from starting. */
export type EntryPointCheckResult =
  | { verdict: 'proceed' }
  | { verdict: 'stop'; entryStatus?: 'plan_approved' | 'research_done' };

/** Why a check, or some of its rows, was not performed. */
export type EntryPointSkipReason =
  | 'no_checkable_name'
  | 'plan_unreadable'
  | 'status_unreadable'
  | 'worktree_unavailable'
  | 'diff_unreadable'
  | 'test_unreadable';

export type HeldRow = EntryPointRow & { key: string };

/** Outcome of the one-transaction hold. */
export type HoldOutcome =
  | { kind: 'held'; rows: HeldRow[] }
  /** Every row was returned before, or the record cannot be read. */
  | { kind: 'already' }
  /** Another writer moved the status. */
  | { kind: 'moved' };

/** Collaborators of the check; the defaults hit the DB and git. */
export interface EntryPointCheckDeps {
  readPlan(taskId: number): Promise<string | null>;
  readStatus(taskId: number): Promise<string | null>;
  findWorktree(taskId: number): Promise<string | null>;
  changedFiles(
    taskId: number,
    worktreePath: string,
  ): Promise<Array<{ filename: string; status: string }>>;
  readTestFile(path: string): Promise<string>;
  entryStatus(taskId: number): Promise<'plan_approved' | 'research_done'>;
  holdOnce(taskId: number, rows: HeldRow[], entry: string, at: Date): Promise<HoldOutcome>;
  resume(taskId: number, entry: string, at: Date): Promise<void>;
  recordSkip(taskId: number, reason: EntryPointSkipReason, rows: EntryPointRow[]): Promise<void>;
}

const database = async () => (await import('../../../config')).prisma;
const selfCheckDeps = async () =>
  (await import('../self-check/self-check-apply')).defaultSelfCheckDeps();

function returnedKeys(records: Array<{ metadata: unknown }>): Set<string> | null {
  const keys = new Set<string>();
  try {
    for (const record of records) {
      const { rows } = JSON.parse(String(record.metadata)) as { rows: Array<{ key: string }> };
      for (const row of rows) keys.add(row.key);
    }
    return keys;
  } catch {
    return null;
  }
}

/** Production collaborators. */
export function defaultEntryPointCheckDeps(): EntryPointCheckDeps {
  return {
    readPlan: async (taskId) => {
      const prisma = await database();
      const row = await prisma.workflowFile.findUnique({
        where: { taskId_fileType: { taskId, fileType: 'plan' } },
        select: { content: true },
      });
      if (row) return row.content;
      const { readWorkflowFile } = await import('../workflow-file-utils');
      return readWorkflowFile(taskId, 'plan');
    },
    readStatus: async (taskId) => {
      const prisma = await database();
      const task = await prisma.task.findUnique({
        where: { id: taskId },
        select: { workflowStatus: true },
      });
      return task?.workflowStatus ?? null;
    },
    findWorktree: async (taskId) => (await selfCheckDeps()).findWorktree(taskId),
    changedFiles: async (taskId, worktreePath) => {
      const { resolvePreferredBaseBranch } = await import('../../task/task-resolver');
      const { getDiff } =
        await import('../../agents/orchestrator/git-operations/core/diff-structured');
      const base = await resolvePreferredBaseBranch(taskId);
      // Same fork point as the diff review; strict so a failure is not "no tests".
      return getDiff(worktreePath, undefined, base ?? undefined, { strict: true });
    },
    readTestFile: (path) => readFile(path, 'utf8'),
    entryStatus: async (taskId) =>
      (await import('../verify-tamper-verdict')).resolveImplementEntryStatus(taskId),
    holdOnce: async (taskId, rows, entry, at) => {
      const prisma = await database();
      // NOTE: Not recordTransition — it swallows write failures, and a return
      // that leaves no record would repeat forever.
      return prisma.$transaction(async (tx): Promise<HoldOutcome> => {
        const returned = returnedKeys(
          await tx.workflowTransition.findMany({
            where: { taskId, cause: ENTRY_POINT_HOLD_CAUSE },
            select: { metadata: true },
          }),
        );
        const fresh = returned ? rows.filter((row) => !returned.has(row.key)) : [];
        if (fresh.length === 0) {
          // A concurrent run may have just returned these rows and moved the task.
          const task = await tx.task.findUnique({
            where: { id: taskId },
            select: { workflowStatus: true },
          });
          return { kind: task?.workflowStatus === 'in_progress' ? 'already' : 'moved' };
        }
        const moved = await tx.task.updateMany({
          where: { id: taskId, workflowStatus: 'in_progress' },
          data: { workflowStatus: entry, updatedAt: at },
        });
        if (moved.count !== 1) return { kind: 'moved' };
        await tx.workflowTransition.create({
          data: {
            taskId,
            fromStatus: 'in_progress',
            toStatus: entry,
            actor: 'system',
            cause: ENTRY_POINT_HOLD_CAUSE,
            metadata: JSON.stringify({ rows: fresh }),
          },
        });
        return { kind: 'held', rows: fresh };
      });
    },
    resume: async (taskId, entry, at) => {
      const deps = await selfCheckDeps();
      await deps.resumeRunner(taskId, {
        updatedAt: at,
        workflowStatus: entry,
        executionId: await deps.latestExecutionId(taskId).catch(() => null),
      });
    },
    recordSkip: async (taskId, reason, rows) => {
      const { appendEvent } = await import('../../memory/timeline');
      await appendEvent({
        eventType: 'entry_point_check_skipped',
        actorType: 'system',
        payload: { taskId, reason, rows },
        correlationId: `task_${taskId}`,
      });
    },
  };
}
