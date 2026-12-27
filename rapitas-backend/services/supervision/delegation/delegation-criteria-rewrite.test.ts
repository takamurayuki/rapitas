/**
 * delegation-criteria-rewrite.test
 *
 * A criteria-review question whose rewrite changes or drops a criterion carries
 * no recommendation on purpose (task 2058), so the 15-minute timeout holds it
 * for a person. Over 14 days ラピ skipped 9 of these as no_recommendation and
 * the supervisor answered them by hand, though its draft agreed in 7. With the
 * operator's approval (2026-12-28) ラピ answers them from its own draft; the
 * question itself still carries no recommendation, so the timeout keeps
 * holding it. Any other question without a recommendation is still left to a
 * person.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';
import { reviewQuestion } from '../../workflow/research-criteria-question';
import { judgeDelegationEligibility, type EligibilityInput } from './delegation-exclusion';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** The rewrite replaces「速い」, so it is not additive. */
const rewriteMd = reviewQuestion('タスク', ['動く', '速い'], {
  verdict: 'revise',
  findings: [{ index: 1, kind: 'unverifiable', problem: '数字が無く確かめられない' }],
  proposed: ['動く', '一覧が1秒以内に出る'],
} as Parameters<typeof reviewQuestion>[2]);

function shadowFor(content: string, picks: [string, string][]) {
  const variant = {
    outcome: 'answered' as const,
    reason: null,
    selections: picks.map(([questionId, selectedKey]) => ({
      questionId,
      selectedKey,
      reason: 'r',
    })),
    text: '',
  };
  return {
    state: 'pending' as const,
    questionSha256: sha(content),
    bodyTruncated: false,
    variants: { withKnowledge: variant, withoutKnowledge: variant },
  };
}

function input(md: string, picks: [string, string][], over: Partial<EligibilityInput> = {}) {
  return {
    activeKinds: new Set(['criteria_adoption', 'design_choice']),
    pauseCause: 'criteria_review_question',
    questionKind: 'execution_continuation',
    content: md,
    shadow: shadowFor(md, picks),
    task: { autoRunExcluded: false, stopping: false, themePaused: false },
    criteriaRevisionCurrent: true,
    ...over,
  } satisfies EligibilityInput;
}

describe('a criteria rewrite that changes a criterion', () => {
  test('still carries no recommendation, so the timeout holds it', () => {
    const q = parseQuestionOptionsBlock(rewriteMd)?.questions.find((x) => x.id === 'criteria');
    expect(q?.recommended).toBe('');
    expect(q?.options.map((o) => o.key)).toEqual(['adopt', 'keep']);
  });

  test.each([['adopt'], ['keep']])('ラピ answers it with its draft choice %s', (key) => {
    const r = judgeDelegationEligibility(input(rewriteMd, [['criteria', key]]));
    expect(r).toMatchObject({ ok: true, category: 'criteria_adoption' });
    expect(r.ok && r.selections).toEqual([
      { questionId: 'criteria', selectedKey: key, reason: 'r' },
    ]);
  });

  test('adopting it after the criteria changed is still refused', () => {
    const r = judgeDelegationEligibility(
      input(rewriteMd, [['criteria', 'adopt']], { criteriaRevisionCurrent: false }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'criteria_changed' });
  });

  test('without a draft it is still left to a person', () => {
    const r = judgeDelegationEligibility(input(rewriteMd, [], { shadow: null }));
    expect(r).toMatchObject({ ok: false, reason: 'no_shadow' });
  });
});

describe('other questions without a recommendation', () => {
  test('a design question without one is still refused', () => {
    const block = {
      kind: 'execution_continuation',
      questions: [
        {
          id: 'design:d1',
          summary: '方式',
          options: [
            { key: 'A', label: '方式A', consequence: '方式Aで進める' },
            { key: 'B', label: '方式B', consequence: '方式Bで進める' },
          ],
          freeTextRequired: false,
          freeTextReason: null,
          recommended: '',
          recommendedReason: '',
        },
      ],
    };
    const md = `# 質問\n\n方式を選んでください。\n\n\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\`\n`;
    const r = judgeDelegationEligibility(
      input(md, [['design:d1', 'A']], { pauseCause: 'file_saved:question' }),
    );
    expect(r).toMatchObject({ ok: false, reason: 'no_recommendation' });
  });
});
