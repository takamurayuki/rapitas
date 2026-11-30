/**
 * Workflow File Utils
 *
 * DB-backed helpers for reading, writing, and versioning workflow Markdown
 * artifacts (research/plan/question/verify). The `WorkflowFile` row IS the
 * content — there is no on-disk mirror for anything written through this
 * module. Superseded versions live in `WorkflowFileVersion` instead of the
 * old `_archive/<timestamp>/` folder convention.
 */
import { readFile } from 'fs/promises';
import { createHash } from 'crypto';
import { join } from 'path';
import { prisma } from '../../config';
import { sanitizeMarkdownContent } from '../../utils/common/mojibake-detector';
import { createLogger } from '../../config/logger';
import { getTaskWorkflowDir } from './workflow-paths';
import { resolveTaskWithThemeAndCategory } from '../task/task-resolver';
import { fileHypothesesFromResearch } from '../memory/hypothesis-from-research';
import { applyHypothesisVerdictsFromVerify } from '../memory/hypothesis-from-verify';
import { recordPlanVersion, withPlanWriteLock } from './plan-growth/plan-version-record';

const log = createLogger('workflow-file-utils');

import type { WorkflowFileType } from './workflow-types';
export type { WorkflowFileType };

// NOTE: Moved out to keep this module under 300 lines; re-exported so every
// import path and every `mock.module` mirror of this module keeps working.
export {
  looksLikeAgentLog,
  sliceFromReportHeading,
  extractMarkdownFromOutput,
} from './workflow-files/report-extract';
export { cleanupRootWorkflowFiles } from './workflow-files/root-cleanup';

/**
 * Resolve a task's identity (task row + category/theme ids) for workflow-file
 * operations.
 *
 * @param taskId - The task ID to resolve. / 解決するタスクID
 * @returns Task identity or null if the task does not exist. / タスクが存在しない場合はnull
 */
export async function resolveWorkflowDir(taskId: number) {
  const task = await resolveTaskWithThemeAndCategory(taskId);
  if (!task) return null;

  const categoryId = task.theme?.categoryId ?? null;
  const themeId = task.themeId ?? null;
  return { task, categoryId, themeId };
}

/**
 * Reads a legacy on-disk workflow file, if present. ONLY used as a transient
 * fallback for the window between server startup and
 * `workflow-db-backfill.ts` completing — once every task's file has been
 * backfilled into `WorkflowFile`, this never matches anything.
 */
async function readLegacyFileFallback(
  taskId: number,
  fileType: WorkflowFileType,
): Promise<string | null> {
  const resolved = await resolveWorkflowDir(taskId).catch(() => null);
  if (!resolved) return null;
  const dir = getTaskWorkflowDir(resolved.categoryId, resolved.themeId, taskId);
  try {
    return await readFile(join(dir, `${fileType}.md`), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Read the content of a workflow file.
 *
 * @param taskId - Task the artifact belongs to. / 対象タスクID
 * @param fileType - The workflow file type to read. / 読み込むワークフローファイルの種類
 * @returns File content string or null if not found. / ファイル内容またはnull
 */
export async function readWorkflowFile(
  taskId: number,
  fileType: WorkflowFileType,
): Promise<string | null> {
  const row = await prisma.workflowFile
    .findUnique({
      where: { taskId_fileType: { taskId, fileType } },
      select: { content: true },
    })
    .catch(() => null);
  if (row) return row.content;

  // Transient backfill-race fallback (see readLegacyFileFallback doc comment).
  const legacyContent = await readLegacyFileFallback(taskId, fileType);
  if (legacyContent != null) {
    await writeWorkflowFile(taskId, fileType, legacyContent).catch((err) => {
      log.warn(
        { err, taskId, fileType },
        '[WorkflowFileUtils] Failed to write through legacy fallback',
      );
    });
    return legacyContent;
  }
  return null;
}

/**
 * Write a workflow file, applying mojibake correction before saving. Any
 * existing content is archived into `WorkflowFileVersion` first so a
 * regenerated plan never silently destroys the previous version.
 *
 * @param taskId - Task the artifact belongs to. / 対象タスクID
 * @param fileType - The workflow file type to write. / 書き込むワークフローファイルの種類
 * @param content - Markdown content to write. / 書き込むMarkdownコンテンツ
 * @returns The sanitized content actually saved. / 実際に保存したサニタイズ済みコンテンツ
 */
/** Error thrown when a split parent's verify.md is saved with open subtasks. */
export class OpenSubtasksError extends Error {
  constructor(openIds: number[]) {
    super(
      `verify.md rejected: parent task has non-terminal subtasks (#${openIds.join(', #')}). ` +
        `Parent completion is driven by subtask-completion-handler once every subtask is terminal.`,
    );
    this.name = 'OpenSubtasksError';
  }
}

/** Error thrown when a versioned write finds the file changed since the caller read it. */
export class WorkflowFileVersionConflictError extends Error {
  constructor(taskId: number, fileType: string) {
    super(`${fileType}.md of task ${taskId} changed since it was read — write refused`);
    this.name = 'WorkflowFileVersionConflictError';
  }
}

/** The version a caller read, for {@link writeWorkflowFile}'s optional compare-and-swap. */
export interface WorkflowFileExpectedVersion {
  id: number;
  sha256: string;
  updatedAt: Date;
}

export async function writeWorkflowFile(
  taskId: number,
  fileType: WorkflowFileType,
  content: string,
  /**
   * When given, the write (and its version-history row) happens only if the
   * stored file is still exactly this version — the no-reply auto-answer
   * must not append to a question a person replaced meanwhile (task 1537).
   */
  expected?: WorkflowFileExpectedVersion,
): Promise<string> {
  // Split-parent guard at the UNIVERSAL choke point. The HTTP save route has
  // the same check (with a friendlier 400), but executor harvests and service
  // paths call this function directly — task 541 completed as a parent with
  // two 'todo' subtasks because the verifier's final message was harvested
  // straight through here, bypassing the route guard.
  if (fileType === 'verify') {
    const TERMINAL = new Set(['done', 'failed', 'cancelled', 'archived']);
    const subtasks = await prisma.task
      .findMany({ where: { parentId: taskId }, select: { id: true, status: true } })
      .catch(() => []);
    const openIds = subtasks.filter((s) => !TERMINAL.has(s.status)).map((s) => s.id);
    if (openIds.length > 0) {
      log.warn(
        { taskId, openIds },
        '[WorkflowFileUtils] Rejected verify.md write: parent has non-terminal subtasks',
      );
      const { recordTransition } = await import('./transition-recorder');
      await recordTransition({
        taskId,
        fromStatus: 'in_progress',
        toStatus: 'in_progress',
        actor: 'system',
        cause: 'verify_blocked_incomplete_subtasks',
        phase: 'verify',
        metadata: { openSubtaskIds: openIds, source: 'writeWorkflowFile' },
        invariantViolation: true,
        invariantMessage: `verify.md rejected at choke point: ${openIds.length} subtasks not terminal`,
      }).catch(() => {});
      throw new OpenSubtasksError(openIds);
    }
  }

  const sanitizeResult = sanitizeMarkdownContent(content);
  if (sanitizeResult.wasFixed) {
    log.info(
      { issues: sanitizeResult.issues },
      `[WorkflowFileUtils] Fixed mojibake in ${fileType}.md`,
    );
  }

  const sha256 = createHash('sha256').update(sanitizeResult.content).digest('hex');
  const sizeBytes = Buffer.byteLength(sanitizeResult.content, 'utf-8');

  const persist = () =>
    prisma.$transaction(async (tx) => {
      const existing = await tx.workflowFile.findUnique({
        where: { taskId_fileType: { taskId, fileType } },
      });
      if (
        expected &&
        (!existing ||
          existing.id !== expected.id ||
          existing.sha256 !== expected.sha256 ||
          existing.updatedAt.getTime() !== expected.updatedAt.getTime())
      ) {
        throw new WorkflowFileVersionConflictError(taskId, fileType);
      }
      if (existing) {
        await tx.workflowFileVersion.create({
          data: {
            taskId,
            fileType,
            content: existing.content,
            sha256: existing.sha256,
            sizeBytes: existing.sizeBytes,
          },
        });
      }
      if (expected) {
        // Conditional on the same version, so a write landing after the read above still loses the race.
        const cas = await tx.workflowFile.updateMany({
          where: { id: expected.id, sha256: expected.sha256, updatedAt: expected.updatedAt },
          data: { content: sanitizeResult.content, sha256, sizeBytes },
        });
        if (cas.count !== 1) throw new WorkflowFileVersionConflictError(taskId, fileType);
        return;
      }
      await tx.workflowFile.upsert({
        where: { taskId_fileType: { taskId, fileType } },
        create: { taskId, fileType, content: sanitizeResult.content, sha256, sizeBytes },
        update: { content: sanitizeResult.content, sha256, sizeBytes },
      });
    });

  if (fileType === 'plan') {
    // NOTE: Every plan save (HTTP, CLI harvest, API executor, legacy import) passes
    // here, so the per-version size is recorded here and for every task state
    // (task 1613). Commit and record share one per-task lock so concurrent saves
    // cannot duplicate a version number or record out of commit order.
    await withPlanWriteLock(taskId, async () => {
      await persist();
      await recordPlanVersion(taskId, sanitizeResult.content, sha256, sizeBytes);
    });
  } else {
    await persist();
  }

  // Seed the agent-memory ledgers from the file's structured sections. This is
  // the UNIVERSAL save choke point — the auto-run path (workflow-cli-executor)
  // writes research/plan via this function directly, NOT through the
  // handleSaveFile API route, so hooks placed only in that route never fired
  // for auto-run tasks (the ledger stayed empty all day despite research
  // writing a valid `## 仮説` section). Fire-and-forget; submitHypothesis
  // dedupes (content hash), so the API path calling this in addition is safe.
  if (fileType === 'research') {
    void fileHypothesesFromResearch(taskId, sanitizeResult.content).catch(() => {});
  } else if (fileType === 'verify') {
    // Explicit verification closes the loop: graduate/refute hypotheses from the
    // verifier's `## 仮説評価` verdicts (real prediction-held judgement), not the
    // weak completion proxy that never crossed the graduation bar.
    void applyHypothesisVerdictsFromVerify(taskId, sanitizeResult.content).catch(() => {});
  }

  return sanitizeResult.content;
}

/**
 * Move a workflow file's content into `WorkflowFileVersion` and clear the
 * live row, so a later phase cannot reuse it. Used when an artifact is
 * rejected (e.g. a log-polluted plan.md on replan): the producing phase then
 * regenerates from scratch instead of re-reading the bad content and looping.
 * Best-effort; a missing row is a no-op.
 *
 * @param taskId - Task the artifact belongs to. / 対象タスクID
 * @param fileType - Artifact to archive. / 退避するファイル種別
 * @returns true when a row was archived. / 退避した場合 true
 */
export async function archiveWorkflowFile(
  taskId: number,
  fileType: WorkflowFileType,
): Promise<boolean> {
  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.workflowFile.findUnique({
        where: { taskId_fileType: { taskId, fileType } },
      });
      if (!existing) return false;
      await tx.workflowFileVersion.create({
        data: {
          taskId,
          fileType,
          content: existing.content,
          sha256: existing.sha256,
          sizeBytes: existing.sizeBytes,
        },
      });
      await tx.workflowFile.delete({ where: { taskId_fileType: { taskId, fileType } } });
      return true;
    });
  } catch (err) {
    log.warn({ err, taskId, fileType }, '[WorkflowFileUtils] Failed to archive workflow file');
    return false;
  }
}
