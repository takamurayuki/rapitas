/**
 * Decision inbox: security specs
 *
 * `[Security]` tasks, and intake questions about exposing something publicly
 * or about authentication that are still waiting for an answer.
 */
import { INTAKE_QUESTION_PREFIX } from '../intake/intake-question-template';
import { parseQuestionOptionsBlock } from '../workflow/question-options-parser';
import { SECURITY_SPEC_KEYWORDS, type DecisionItem, type InboxStore } from './decision-inbox-types';

export const SECURITY_TITLE_PREFIX = '[Security]';

/**
 * Whether a question body is an intake question. The intake template puts a
 * guidance paragraph before its `## 質問N` headings, so a heading line
 * anywhere counts, as does an explicit `spec_change` kind.
 */
function isIntakeQuestion(content: string): boolean {
  if (parseQuestionOptionsBlock(content)?.kind === 'spec_change') return true;
  return content.split(/\r?\n/).some((line) => line.startsWith(INTAKE_QUESTION_PREFIX));
}

/**
 * The security-spec item one question body yields, if any.
 *
 * @param taskId - Task the question belongs to / 対象タスク
 * @param title - Task title, the summary fallback / タスク名
 * @param content - question.md body / 質問本文
 * @returns The item for a security-related intake question, else null / 該当すれば項目
 */
export function securityQuestionItem(
  taskId: number,
  title: string,
  content: string,
): DecisionItem | null {
  if (!isIntakeQuestion(content) || !SECURITY_SPEC_KEYWORDS.test(content)) return null;
  const q = parseQuestionOptionsBlock(content)?.questions[0];
  return {
    taskId,
    kind: 'securitySpec',
    summary: q?.summary ?? title,
    recommended: q?.recommended ?? '',
    recommendedReason: q?.recommendedReason ?? '',
  };
}

/**
 * Collect security-related decisions.
 *
 * @param store - Inbox read store / 読み取りストア
 * @returns `[Security]`-task items and intake-question items, kept apart for counting / 項目一覧
 */
export async function collectSecuritySpecs(
  store: InboxStore,
): Promise<{ titled: DecisionItem[]; questions: DecisionItem[] }> {
  const titled: DecisionItem[] = [];
  const questions: DecisionItem[] = [];
  for (const t of await store.findSecurityTitledTasks()) {
    // Prefix only: a title that merely mentions [Security] midway is not a security incident task.
    if (!t.title.startsWith(SECURITY_TITLE_PREFIX)) continue;
    titled.push({
      taskId: t.id,
      kind: 'securitySpec',
      summary: t.title,
      recommended: '',
      recommendedReason: '',
    });
  }
  for (const row of await store.findAwaitingQuestions()) {
    const item = securityQuestionItem(row.taskId, row.title, row.content);
    if (item) questions.push(item);
  }
  return { titled, questions };
}
