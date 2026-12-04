/**
 * self-check-question
 *
 * The question.md body asked when the implementer's self-check holds did not
 * clear after two rounds (task 1583). The first question recommends sending
 * the task back to the implementer; a later one in the same cycle asks a
 * person without a recommendation. Pure text.
 */
import type { HandoffDecision } from './self-check-handoff';

/**
 * The question.md body for a task whose holds did not clear.
 *
 * @param p - Task title, decision and the count of earlier questions / 質問の材料
 * @returns question.md markdown with one json:options block / 質問の本文
 */
export function buildHoldQuestion(p: {
  taskTitle: string;
  decision: HandoffDecision;
  priorQuestions: number;
}): string {
  const lines = p.decision.blockers.map(
    (b) =>
      // Backslashes first: escaping them after the pipe would double the pipe's own escape.
      `| ${b.kind} | ${b.detail.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')}${b.ids?.length ? `（${b.ids.slice(0, 8).join(', ')}）` : ''} |`,
  );
  const kinds = [...new Set(p.decision.blockers.map((b) => b.kind))].join('、');
  const first = p.priorQuestions === 0;
  const options = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'self_check_hold',
        summary: '自己確認が2回の保留で解消しない',
        options: [
          {
            key: 'A',
            label: '実装の担当に戻して直させる',
            consequence: '計画は変えず、実装の担当が保留の理由を直して再び自己確認を通す',
            planImpact: 'none',
          },
          {
            key: 'B',
            label: '計画を作り直す',
            consequence: '保留の理由が計画の欠落によるものとして、計画の担当が計画を作り直す',
            planImpact: 'approach',
            planRevision: true,
          },
        ],
        freeTextRequired: !first,
        freeTextReason: first ? null : '同じ実装サイクルで2回目の質問のため、人の判断を求める',
        recommended: first ? 'A' : '',
        recommendedReason: first
          ? `保留の理由は ${p.decision.blockers.length} 件（${kinds}）で、どれも実装の担当が直せる種類のため`
          : '',
      },
    ],
  };
  return [
    `# 実装フェーズからの質問: 自己確認が解消しない`,
    '',
    `タスク「${p.taskTitle}」は、検証に出す前の自己確認で2回続けて保留になりました。検証には進めていません。`,
    '',
    '| 種類 | 内容 |',
    '| --- | --- |',
    ...lines,
    '',
    '```json:options',
    JSON.stringify(options),
    '```',
    '',
  ].join('\n');
}
