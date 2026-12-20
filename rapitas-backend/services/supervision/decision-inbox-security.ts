/**
 * Decision inbox: security specs
 *
 * Intake questions about exposing something publicly or about authentication
 * that are still waiting for an answer.
 *
 * NOTE: A `[Security]` title is not a decision by itself. Until 2026-12-20 it kept the task out
 * of auto-run, so a fix for a known hole sat until a person released it. Security fixes now
 * start like any other task; the ones that need a judgement ask a question, which is held here.
 */
import { INTAKE_QUESTION_PREFIX } from '../intake/intake-question-template';
import { parseQuestionOptionsBlock } from '../workflow/question-options-parser';
import { SECURITY_SPEC_KEYWORDS, type DecisionItem, type InboxStore } from './decision-inbox-types';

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
 * @returns One item per waiting intake question / 回答待ちの質問ごとの項目
 */
export async function collectSecuritySpecs(store: InboxStore): Promise<DecisionItem[]> {
  const items: DecisionItem[] = [];
  for (const row of await store.findAwaitingQuestions()) {
    const item = securityQuestionItem(row.taskId, row.title, row.content);
    if (item) items.push(item);
  }
  return items;
}
