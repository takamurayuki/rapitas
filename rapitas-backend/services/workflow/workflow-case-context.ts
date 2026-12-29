/**
 * Workflow Case Context (R9 — case-based reasoning injection)
 *
 * Finds the nearest SOLVED similar task (by title or by planned files) and renders its plan + verification
 * outcome as a worked example for the planner/implementer. Retrieving and
 * adapting the closest solved case beats abstract lesson text (DS-Agent CBR
 * +36%, arXiv:2402.17453; own-trajectory workflows, AWM arXiv:2409.07429):
 * a concrete plan-that-worked carries file names, ordering, and pitfalls that
 * distilled prose loses. Read-only; every failure degrades to ''.
 */
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { bigramJaccard } from '../memory/theme-saturation';
import { extractTaskFit } from './task-fit/task-fit';
import { allFitFiles } from './task-fit/auto-split/task-fit-measure';
import { resolveWorkflowDir, readWorkflowFile } from './workflow-file-utils';

const log = createLogger('workflow:case-context');

/** Minimum title similarity for a case to count as "similar". */
const MIN_SIMILARITY = 0.25;
/** Minimum planned-file overlap for a case to count as "similar". */
const MIN_FILE_SIMILARITY = 0.2;
/** Cases injected. */
const MAX_CASES = 1;
/** Per-artifact excerpt budgets (chars) — bound prompt growth. */
const PLAN_EXCERPT = 2200;
const VERIFY_EXCERPT = 700;

/** A solved case rendered into the prompt. */
export interface SolvedCase {
  taskId: number;
  title: string;
  similarity: number;
  plan: string;
  verifySummary: string | null;
}

/** Which measure put a case into the ranking. */
export type CaseMatch = 'title' | 'files';

/** Planned files of the research.md task-fit block; prose is never scanned. */
function plannedFilesOf(research: string | null): Set<string> {
  const fit = research ? extractTaskFit(research) : null;
  return new Set(fit ? allFitFiles(fit) : []);
}

/** Jaccard of two file sets; 0 when either is empty. */
function fileOverlap(a: ReadonlySet<string>, b: ReadonlySet<string> | undefined): number {
  if (!b || a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const file of a) if (b.has(file)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/**
 * Rank solved candidates by title similarity and planned-file overlap. Pure and unit-testable.
 *
 * @param current - Current task title. / 現タスクの照合文字列
 * @param candidates - Solved tasks, newest first (ties keep this order). / 解決済み候補(新しい順)
 * @param currentFiles - Planned files of the current task. / 現タスクの変更予定ファイル
 * @returns Candidates passing either threshold, best first. / どちらかの条件を満たす候補
 */
export function rankSolvedCases<
  T extends { id: number; title: string; files?: ReadonlySet<string> },
>(
  current: string,
  candidates: T[],
  currentFiles: ReadonlySet<string> = new Set(),
): Array<T & { similarity: number; matchedBy: CaseMatch }> {
  return candidates
    .flatMap((c) => {
      const title = bigramJaccard(current, c.title);
      const files = fileOverlap(currentFiles, c.files);
      const byTitle = title >= MIN_SIMILARITY;
      const byFiles = files >= MIN_FILE_SIMILARITY;
      if (!byTitle && !byFiles) return [];
      // Only a measure that passed its threshold can be the reason; ties go to the title.
      const matchedBy: CaseMatch = byFiles && (!byTitle || files > title) ? 'files' : 'title';
      return [{ ...c, similarity: Math.max(title, files), matchedBy }];
    })
    .sort((a, b) => b.similarity - a.similarity);
}

/**
 * Render solved cases as a prompt section. Pure and unit-testable.
 *
 * @param cases - Cases with artifacts loaded. / 成果物読込済みケース
 * @param language - Output language. / 出力言語
 * @returns Markdown section, '' when no cases. / 節（無ければ空）
 */
export function renderCaseSection(cases: SolvedCase[], language: 'ja' | 'en'): string {
  if (cases.length === 0) return '';
  const items = cases
    .map((c) => {
      const head =
        language === 'ja'
          ? `## 類似の解決済みタスク #${c.taskId}: ${c.title}（類似度 ${Math.round(c.similarity * 100)}%）`
          : `## Similar solved task #${c.taskId}: ${c.title} (similarity ${Math.round(c.similarity * 100)}%)`;
      const planLabel =
        language === 'ja'
          ? '### 当時の計画（実際に完了した plan.md 抜粋）'
          : '### The plan that worked (plan.md excerpt)';
      const verifyLabel = language === 'ja' ? '### 検証結果の要点' : '### Verification outcome';
      const parts = [head, planLabel, c.plan.slice(0, PLAN_EXCERPT)];
      if (c.verifySummary) parts.push(verifyLabel, c.verifySummary.slice(0, VERIFY_EXCERPT));
      return parts.join('\n');
    })
    .join('\n\n');
  const lead =
    language === 'ja'
      ? '# 参考事例（CBR — 過去に完了した最近傍タスク）\n\n以下は本タスクに最も近い**完了済み**タスクの計画と結果です。ファイル構成・手順の順序・落とし穴の参考にしてください。ただし**コピペせず**、本タスクの要件・現在のコードに適応させること。要件が異なる箇所は事例より本タスクを優先します。'
      : '# Reference case (CBR — nearest previously SOLVED task)\n\nBelow is the plan and outcome of the most similar COMPLETED task. Use it for file layout, step ordering, and pitfalls — but ADAPT it to this task and the current code; where requirements differ, this task wins.';
  return `${lead}\n\n${items}`;
}

/**
 * Build the case-based-reasoning section for a task: nearest solved similar
 * task's plan + verify summary. Best-effort — '' on any failure, missing
 * artifacts (e.g. cleaned-up md files) simply skip that candidate.
 *
 * @param taskId - Current task. / 現タスク
 * @param task - Title used as the similarity probe; files come from research.md. / 照合入力
 * @param language - Output language. / 出力言語
 * @returns Markdown section, or ''. / 節（無ければ空）
 */
export async function buildCaseContext(
  taskId: number,
  task: { title: string; description: string | null },
  language: 'ja' | 'en' = 'ja',
): Promise<string> {
  try {
    const row = await prisma.task
      .findUnique({ where: { id: taskId }, select: { themeId: true } })
      .catch(() => null);
    // NOTE: Removed the recent-80 `take` — older solved cases of the theme were never found.
    const solved = await prisma.task.findMany({
      where: {
        id: { not: taskId },
        parentId: null,
        status: { in: ['done', 'completed'] },
        ...(row?.themeId != null ? { themeId: row.themeId } : {}),
      },
      orderBy: [{ completedAt: 'desc' }, { updatedAt: 'desc' }],
      select: { id: true, title: true },
    });
    if (solved.length === 0) return '';

    const currentFiles = plannedFilesOf(await readWorkflowFile(taskId, 'research'));
    let candidates: Array<{ id: number; title: string; files?: Set<string> }> = solved;
    if (currentFiles.size > 0) {
      // One query for all candidates: a theme holds hundreds of solved tasks.
      const rows = await prisma.workflowFile.findMany({
        where: { taskId: { in: solved.map((c) => c.id) }, fileType: 'research' },
        select: { taskId: true, content: true },
      });
      const filesById = new Map(rows.map((r) => [r.taskId, plannedFilesOf(r.content)]));
      candidates = solved.map((c) => ({ ...c, files: filesById.get(c.id) }));
    }

    const ranked = rankSolvedCases(task.title, candidates, currentFiles);
    const cases: SolvedCase[] = [];
    const matchedBy: CaseMatch[] = [];
    for (const cand of ranked) {
      if (cases.length >= MAX_CASES) break;
      const resolved = await resolveWorkflowDir(cand.id).catch(() => null);
      if (!resolved) continue;
      // Completed-task cleanup deletes workflow rows — a case without its plan
      // carries nothing concrete to adapt, so skip it.
      const plan = await readWorkflowFile(cand.id, 'plan').catch(() => null);
      if (!plan?.trim()) continue;
      const verify = await readWorkflowFile(cand.id, 'verify').catch(() => null);
      cases.push({
        taskId: cand.id,
        title: cand.title,
        similarity: cand.similarity,
        plan,
        verifySummary: verify?.trim() ? verify : null,
      });
      matchedBy.push(cand.matchedBy);
    }
    const section = renderCaseSection(cases, language);
    if (section) {
      log.info(
        {
          taskId,
          cases: cases.map((c, i) => ({
            id: c.taskId,
            sim: c.similarity,
            matchedBy: matchedBy[i],
          })),
        },
        '[case-context] Injecting solved-case reference (CBR)',
      );
    }
    return section;
  } catch (err) {
    log.warn({ err, taskId }, '[case-context] Failed to build case context — skipping');
    return '';
  }
}
