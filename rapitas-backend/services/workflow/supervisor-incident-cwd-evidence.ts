/**
 * supervisor-incident-cwd-evidence
 *
 * The working-directory half of the supervisor evidence: the configured
 * directories and the cwd the newest execution reported. Also owns the
 * defensive query wrapper the other evidence readers share.
 */
import { prisma } from '../../config/database';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';

/** How much of an execution output head is scanned for the cwd line. */
const OUTPUT_HEAD_CHARS = 4000;

/**
 * Provider-agnostic match for the runner's first log line, e.g.
 * `[Claude Code] Working directory: C:\...` (claude-code) or the codex
 * equivalent — the prefix inside the brackets is deliberately not pinned.
 */
const WORKING_DIRECTORY_LINE = /\[[^\]]+\]\s*Working directory:\s*(.+)/;

/**
 * Runs one query defensively: BOTH async rejections and synchronous throws
 * collapse to the fallback. The existing `.catch()` style only covers
 * rejections — a mocked/partial prisma where a model is undefined throws
 * synchronously and would otherwise take the whole gathering (and the caller's
 * other findings) down with it.
 *
 * @param fn - Query thunk. / クエリ実行関数
 * @param fallback - Value on any failure. / 失敗時の値
 * @returns Query result or the fallback. / 結果またはフォールバック
 */
export async function safeQuery<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

/**
 * Extracts the working directory from an execution output head.
 *
 * @param outputHead - First chunk of AgentExecution.output. / 実行出力の先頭
 * @returns The cwd and the raw matched line, or null. / cwdと該当行、無ければnull
 */
export function parseWorkingDirectory(
  outputHead: string | null,
): { cwd: string; line: string } | null {
  if (!outputHead) return null;
  const match = WORKING_DIRECTORY_LINE.exec(outputHead);
  if (!match) return null;
  const cwd = (match[1] ?? '').trim();
  if (!cwd) return null;
  return { cwd, line: match[0].trim() };
}

/**
 * The configured working directories and the cwd of the newest execution. The
 * execution is read only when a directory is configured, to keep the pass cheap.
 *
 * @param taskId - Candidate task / 対象タスク
 * @returns The cwd part of the evidence / 作業ディレクトリ側の証拠
 */
export async function gatherExecutionCwdEvidence(taskId: number) {
  const taskRow = await safeQuery(
    () =>
      prisma.task.findUnique({
        where: { id: taskId },
        select: { workingDirectory: true, theme: { select: { workingDirectory: true } } },
      }),
    null,
  );
  const themeWorkingDirectory = taskRow?.theme?.workingDirectory ?? null;
  const taskWorkingDirectory = taskRow?.workingDirectory ?? null;

  let executionCwd: string | null = null;
  let executionCwdLine: string | null = null;
  let executionAtMs: number | null = null;
  if (themeWorkingDirectory !== null || taskWorkingDirectory !== null) {
    const latestExec = await safeQuery(async () => {
      // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
      const ofTask = await taskExecutionFilter(prisma, taskId);
      if (!ofTask) return null;
      return prisma.agentExecution.findFirst({
        where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
        orderBy: { createdAt: 'desc' },
        select: { output: true, completedAt: true, heartbeatAt: true, createdAt: true },
      });
    }, null);
    const parsed = parseWorkingDirectory(latestExec?.output?.slice(0, OUTPUT_HEAD_CHARS) ?? null);
    executionCwd = parsed?.cwd ?? null;
    executionCwdLine = parsed?.line ?? null;
    const at = latestExec?.completedAt ?? latestExec?.heartbeatAt ?? latestExec?.createdAt ?? null;
    executionAtMs = at instanceof Date ? at.getTime() : null;
  }
  return {
    themeWorkingDirectory,
    taskWorkingDirectory,
    executionCwd,
    executionCwdLine,
    executionAtMs,
  };
}
