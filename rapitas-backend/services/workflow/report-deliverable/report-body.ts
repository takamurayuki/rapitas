/**
 * report-body
 *
 * Reads the saved report body of a task and renders it as a context section
 * (task 1868). Not responsible for saving it or for judging the declaration:
 * only a declared task can have the row (see the file-save guard).
 *
 * NOTE: The database is imported lazily, so a context test's replacement of
 * `config/database` applies and no real database is opened.
 */
import { truncateWithNotice } from '../phase-critic/phase-critic.input';

/** Longest body handed to a role; the middle of a longer one is cut. */
const REPORT_CONTEXT_MAX_CHARS = 20_000;

const TEXT = {
  ja: {
    header: '# 報告の本文（このタスクの成果物 — 保存済みの最新版）',
    guide: (url: string) =>
      `全文は \`GET ${url}\` で読めます。中略されている場合や更新する場合は、まず全文を読んでください。`,
  },
  en: {
    header: "# Report body (this task's deliverable — latest saved version)",
    guide: (url: string) =>
      `Read the full text with \`GET ${url}\`. Read it first when the middle is cut or before updating it.`,
  },
};

/**
 * The saved report body.
 *
 * @param taskId - Task / タスクID
 * @returns The body, or null when absent, blank or unreadable / 本文。無い・空白のみ・読めないときは null
 */
export async function readReportBody(taskId: number): Promise<string | null> {
  try {
    const { prisma } = await import('../../../config/database');
    const row = await prisma.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'report' } },
      select: { content: true },
    });
    return row?.content?.trim() ? row.content : null;
  } catch {
    // The body is reference material: the caller continues without it.
    return null;
  }
}

/**
 * The report body as a role-context section.
 *
 * @param taskId - Task / タスクID
 * @param language - Output language / 出力言語
 * @returns The section, or '' when there is no body / 節。本文が無ければ空文字
 */
export async function buildReportBodySection(
  taskId: number,
  language: 'ja' | 'en',
): Promise<string> {
  const body = await readReportBody(taskId);
  if (!body) return '';
  const { header, guide } = TEXT[language];
  const url = `http://127.0.0.1:3001/workflow/tasks/${taskId}/files/report`;
  const { text } = truncateWithNotice(body, REPORT_CONTEXT_MAX_CHARS);
  return `${header}\n\n${guide(url)}\n\n${text}`;
}
