/**
 * ask-rapi-eligibility.test
 *
 * Task 1605: every row of the eligibility table (before the answer) and of the
 * answer check (after it), one case or more each.
 */
import { describe, expect, test } from 'bun:test';
import {
  MAX_ASKS_PER_EXECUTION,
  checkRapiAnswer,
  judgeAskEligibility,
  toRecordQuestions,
  type AskEligibilityInput,
  type RapiReply,
} from './ask-rapi-eligibility';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';

type Opt = Record<string, unknown>;
const question = (
  over: {
    kind?: string | null;
    options?: Opt[];
    recommended?: string;
    extra?: Opt;
    body?: string;
  } = {},
) => {
  const block: Record<string, unknown> = {
    questions: [
      {
        id: 'Q1',
        summary: '待ち方を選ぶ',
        options: over.options ?? [
          { key: 'A', label: '短いポーリング', consequence: '応答はすぐ戻る' },
          { key: 'B', label: '長い1回の要求', consequence: '接続が切れると答えを失う' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: over.recommended ?? 'A',
        recommendedReason: '計画のとおり',
        ...(over.extra ?? {}),
      },
    ],
  };
  if (over.kind !== null) block.kind = over.kind ?? 'execution_continuation';
  return `# 実装フェーズからの質問\n\n${over.body ?? '待ち方を決めたい。'}\n\n\`\`\`json:options\n${JSON.stringify(block)}\n\`\`\`\n`;
};

const input = (over: Partial<AskEligibilityInput> = {}): AskEligibilityInput => ({
  activeKinds: new Set(['design_choice']),
  content: question(),
  task: {
    workflowStatus: 'in_progress',
    autoRunExcluded: false,
    themePaused: false,
    stopping: false,
  },
  runningExecutionId: 7,
  runningExecutionRole: 'workflow-implementer',
  askCount: 0,
  ...over,
});
const reason = (i: AskEligibilityInput) => {
  const v = judgeAskEligibility(i);
  return v.ok ? 'ok' : v.reason;
};
const task = (over: Partial<AskEligibilityInput['task']>) => ({ ...input().task, ...over });

describe('judgeAskEligibility — the 13 rows in order', () => {
  test('a delegated design choice from a running implementer is allowed', () => {
    const v = judgeAskEligibility(input());
    expect(v.ok).toBe(true);
    expect(v.category).toBe('design_choice');
  });

  test.each([
    ['1 unparseable: no options block', input({ content: '迷っています' }), 'unparseable'],
    [
      '2 kind_not_delegable: a single-option question has no delegable kind',
      input({ content: question({ options: [{ key: 'A', label: 'x' }], recommended: 'A' }) }),
      'kind_not_delegable',
    ],
    ['3 kind_disabled: the kind is not active', input({ activeKinds: new Set() }), 'kind_disabled'],
    [
      '4 cause_not_allowed: not an execution_continuation block',
      input({ content: question({ kind: null }) }),
      'cause_not_allowed',
    ],
    [
      '5 no_recommendation: the recommendation is not among the options',
      input({ content: question({ recommended: 'Z' }) }),
      'no_recommendation',
    ],
    [
      '6 flagged_option: free text required',
      input({ content: question({ extra: { freeTextRequired: true, freeTextReason: 'パス' } }) }),
      'flagged_option',
    ],
    [
      '6 flagged_option: an option needs operator action',
      input({
        content: question({
          options: [
            { key: 'A', label: '短いポーリング' },
            { key: 'B', label: '別の手', requiresOperatorAction: true },
          ],
        }),
      }),
      'flagged_option',
    ],
    ['8 excluded', input({ task: task({ autoRunExcluded: true }) }), 'excluded'],
    ['8 theme_paused', input({ task: task({ themePaused: true }) }), 'theme_paused'],
    ['8 stopping', input({ task: task({ stopping: true }) }), 'stopping'],
    [
      '9 revision_route: an option goes to the planner',
      input({
        content: question({
          options: [
            { key: 'A', label: '短いポーリング' },
            { key: 'B', label: '計画を変える', planImpact: 'approach', planRevision: true },
          ],
        }),
      }),
      'revision_route',
    ],
    ...[[{ from: '速い', to: '1秒以内' }], null].map(
      (criteriaChanges): [string, AskEligibilityInput, string] => [
        `9 revision_route: criteriaChanges ${JSON.stringify(criteriaChanges)}`,
        input({
          content: question({
            options: [
              { key: 'A', label: '短いポーリング', planImpact: 'none', criteriaChanges },
              { key: 'B', label: '長い要求' },
            ],
          }),
        }),
        'revision_route',
      ],
    ),
    [
      '11 not_implementer_phase',
      input({ task: task({ workflowStatus: 'awaiting_question' }) }),
      'not_implementer_phase',
    ],
    ['12 no_running_execution', input({ runningExecutionId: null }), 'no_running_execution'],
    [
      '13 ask_limit_reached at the limit exactly',
      input({ askCount: MAX_ASKS_PER_EXECUTION }),
      'ask_limit_reached',
    ],
  ])('%s', (_name, i, expected) => {
    expect(reason(i)).toBe(expected);
  });

  test('5 no_recommendation: two questions, one without a valid recommendation', () => {
    // A design-id question stays design_choice without a recommendation.
    const content = question()
      .replace('"id":"Q1"', '"id":"design:d1"')
      .replace('"recommended":"A"', '"recommended":""');
    expect(reason(input({ content }))).toBe('no_recommendation');
  });

  test('7 needs_human: a security intake-style question', () => {
    const content = question({ body: '## 質問1\n認証の扱いを決めたい。' });
    expect(reason(input({ content }))).toBe('needs_human');
  });

  test.each(['plan_approved', 'research_done'])('a running implementer at %s is allowed', (s) => {
    expect(reason(input({ task: task({ workflowStatus: s }) }))).toBe('ok');
  });

  test.each(['awaiting_question', 'completed', null])('表に無い状態は実装役でも断る: %s', (s) => {
    expect(reason(input({ task: task({ workflowStatus: s }) }))).toBe('not_implementer_phase');
  });

  test('表に無い状態は実行の有無より先に断る', () => {
    const i = input({ task: task({ workflowStatus: 'completed' }), runningExecutionId: null });
    expect(reason(i)).toBe('not_implementer_phase');
  });

  test('a running execution without a role is refused', () => {
    expect(reason(input({ runningExecutionRole: null }))).toBe('not_implementer_phase');
  });

  test('one below the limit is still allowed', () => {
    expect(reason(input({ askCount: MAX_ASKS_PER_EXECUTION - 1 }))).toBe('ok');
  });

  test.each([
    ['schema', 'スキーマに列を追加するか決めたい。'],
    ['protected_path', '保護パスに触れるか決めたい。'],
    ['new_dependency', '新しい依存を入れるか決めたい。'],
    ['review_override', '差分レビューを通すか決めたい。'],
    ['irreversible', '古い行を削除するか決めたい。'],
    ['undecided', '方針未定のまま決めたい。'],
  ])('10 excluded word group %s', (group, body) => {
    expect(reason(input({ content: question({ body }) }))).toBe(group);
  });
});

const block = parseQuestionOptionsBlock(question())!;
const NOW = new Date('2026-12-04T00:00:00Z');
const LATER = new Date('2026-12-04T00:02:00Z');
const answered = (selections: RapiReply['selections']): RapiReply => ({
  outcome: 'answered',
  selections,
});
const check = (reply: RapiReply, over: { recheck?: 'kind_disabled' | null; now?: Date } = {}) =>
  checkRapiAnswer({
    block,
    reply,
    recheck: over.recheck ?? null,
    now: over.now ?? NOW,
    deadlineAt: LATER,
  });

describe('checkRapiAnswer — the 6 rows after the answer', () => {
  test('the recommended choice is handed over', () => {
    const r = check(answered([{ questionId: 'Q1', selectedKey: 'A', reason: 'r' }]));
    expect(r).toEqual({
      ok: true,
      selections: [{ questionId: 'Q1', selectedKey: 'A', reason: 'r' }],
      matchedRecommendation: true,
    });
  });

  test('a valid choice other than the recommendation is handed over and marked', () => {
    const r = check(answered([{ questionId: 'Q1', selectedKey: 'B', reason: 'r' }]));
    expect(r.ok && r.matchedRecommendation).toBe(false);
    expect(r.ok).toBe(true);
  });

  test.each([
    ['model_unavailable', 'unavailable'],
    ['lessons_unavailable', 'unavailable'],
    ['evidence_unavailable', 'unavailable'],
    ['needs_human', 'refused'],
    ['no_options_block', 'refused'],
    ['invalid_choice', 'refused'],
  ])('escalate %s -> %s', (why, outcome) => {
    expect(check({ outcome: 'escalate', reason: why, selections: [] })).toEqual({
      ok: false,
      outcome: outcome as 'refused',
      reason: why as 'needs_human',
    });
  });

  test('an answer for only some questions is answer_incomplete', () => {
    expect(check(answered([]))).toMatchObject({ ok: false, reason: 'answer_incomplete' });
    expect(
      check(
        answered([
          { questionId: 'Q1', selectedKey: 'A', reason: 'r' },
          { questionId: 'Q1', selectedKey: 'B', reason: 'r' },
        ]),
      ),
    ).toMatchObject({ ok: false, reason: 'answer_incomplete' });
  });

  test('a key outside the options is answer_invalid_choice', () => {
    expect(check(answered([{ questionId: 'Q1', selectedKey: 'Z', reason: 'r' }]))).toMatchObject({
      ok: false,
      outcome: 'refused',
      reason: 'answer_invalid_choice',
    });
  });

  test('an id that is not a question is answer_invalid_choice', () => {
    expect(
      check(
        answered([
          { questionId: 'Q1', selectedKey: 'A', reason: 'r' },
          { questionId: 'Q9', selectedKey: 'A', reason: 'r' },
        ]),
      ),
    ).toMatchObject({ ok: false, reason: 'answer_invalid_choice' });
  });

  test('a changed task or kind refuses with the re-check reason', () => {
    const ok = answered([{ questionId: 'Q1', selectedKey: 'A', reason: 'r' }]);
    expect(check(ok, { recheck: 'kind_disabled' })).toMatchObject({
      outcome: 'refused',
      reason: 'kind_disabled',
    });
  });

  test('after the deadline it times out; at the deadline exactly it is still answered', () => {
    const ok = answered([{ questionId: 'Q1', selectedKey: 'A', reason: 'r' }]);
    expect(check(ok, { now: new Date(LATER.getTime() + 1) })).toMatchObject({
      outcome: 'timed_out',
      reason: 'deadline_passed',
    });
    expect(check(ok, { now: LATER }).ok).toBe(true);
  });
});

describe('toRecordQuestions', () => {
  test('fills the chosen key and keeps the recommendation', () => {
    const [q] = toRecordQuestions(block, [{ questionId: 'Q1', selectedKey: 'B' }]);
    expect(q).toMatchObject({
      id: 'Q1',
      category: 'design_choice',
      recommended: 'A',
      selectedKey: 'B',
      selectionSource: 'selections',
    });
    expect(toRecordQuestions(block)[0].selectedKey).toBeNull();
  });
});
