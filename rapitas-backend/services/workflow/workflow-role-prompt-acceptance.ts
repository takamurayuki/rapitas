/**
 * Workflow Role Prompt — Acceptance Block
 *
 * Renders a task's explicit acceptance criteria as the numbered block appended
 * to the task-info prompt, and its goals and constraints before them. Split out
 * of workflow-role-prompts.ts (300-line threshold); not responsible for
 * resolving which criteria apply.
 */
import {
  parseAcceptanceCriteria,
  resolveAcceptanceCriteria,
} from '../agents/verification/acceptance-self-check';

/** The task fields the task-info block is built from. */
export interface RolePromptTask {
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  /** JSON string list, as stored on the task / タスクに保存された JSON の一覧 */
  goals?: string | null;
  /** JSON string list, as stored on the task / タスクに保存された JSON の一覧 */
  constraints?: string | null;
}

/**
 * Build the goals and constraints blocks, or '' when the task has neither.
 *
 * NOTE: The verifier and the diff review are given both lists and judge against them.
 * Researcher, planner and implementer were given only the title, the description and
 * the criteria, so a decision recorded as a constraint was enforced on work whose
 * author never saw it (task 1974, 2026-12-17).
 *
 * @param task - Task fields / タスク項目
 * @param language - Output language / 出力言語
 * @returns Block text starting with a blank line, or '' / 目的と制約のブロック
 */
export function buildGoalsAndConstraintsBlock(task: RolePromptTask, language: 'ja' | 'en'): string {
  const list = (items: string[]) => items.map((item, i) => `${i + 1}. ${item}`).join('\n');
  const goals = parseAcceptanceCriteria(task.goals);
  const constraints = parseAcceptanceCriteria(task.constraints);
  const ja = language === 'ja';
  return (
    (goals.length ? `\n\n${ja ? '## 目的' : '## Goals'}\n${list(goals)}` : '') +
    (constraints.length
      ? '\n\n' +
        (ja
          ? '## 制約\n以下は必ず守ってください。「決定済み」と書かれた項目は、すでに決まった設計判断です。調査結果や計画と食い違う場合は、制約のほうに従ってください。守れない場合は、進めずに質問で止まってください。\n'
          : '## Constraints\nThese must hold. Items marked as decided are design decisions already made: when research or a plan disagrees, follow the constraint. If one cannot be kept, stop with a question instead of going on.\n') +
        list(constraints)
      : '')
  );
}

/**
 * Build the acceptance-criteria block, or an empty string when there are none.
 *
 * @param task - Task fields the criteria are resolved from / 受入条件を引くタスク項目
 * @param language - Output language / 出力言語
 * @returns Block text starting with a blank line, or '' / 受入条件ブロック
 */
export function buildAcceptanceBlock(task: RolePromptTask, language: 'ja' | 'en'): string {
  const criteria = resolveAcceptanceCriteria(task);
  return criteria.length
    ? '\n\n' +
        (language === 'ja'
          ? '## 明示された受入条件\n以下の各条件を計画・実装・検証に対応づけてください。調査結果や過去の計画を理由に省略しないでください。既存計画との矛盾や欠落は完了扱いせず報告し、正規の再計画経路で解消してください。\n'
          : '## Explicit acceptance criteria\nMap every criterion to planning, implementation and verification. Do not omit criteria based on prior research or plans. Report contradictions or omissions in an existing plan and resolve them through the supported replanning flow before claiming completion.\n') +
        criteria.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n')
    : '';
}
