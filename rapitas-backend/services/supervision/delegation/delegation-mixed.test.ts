/**
 * delegation-mixed.test
 *
 * Task 2235: a question that mixes a criteria rewrite and a design choice is
 * delegated only when every kind in it is delegable and enabled, and its
 * outcome counts for each of those kinds. Pure rules; no DB.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { reviewQuestion } from '../../workflow/research-criteria-question';
import type { TransitionRow } from '../answer-records/answer-record-collect';
import { assessDelegatedAnswers, type TaskOutcomeSource } from './delegation-demotion';
import { judgeDelegationEligibility } from './delegation-exclusion';
import type { DelegationKind, DelegationState } from './delegation-policy';

const designQuestion = (id: string) => ({
  id,
  summary: '数え方',
  options: [
    { key: 'A', label: '単一の種類だけ数える' },
    { key: 'B', label: '混ざった回答も数える' },
  ],
  freeTextRequired: false,
  freeTextReason: null,
  recommended: 'A',
  recommendedReason: '変える範囲が小さい',
});

/** The production criteria question carrying extra questions; `additive` false drops the recommendation. */
const mixedMd = (ids: string[] = ['design:d1'], additive = true) =>
  reviewQuestion(
    'タスク',
    ['動く', '速い'],
    {
      verdict: 'revise',
      findings: [{ index: 0, kind: 'unverifiable', problem: '作業中に確かめられない' }],
      proposed: additive ? ['動く', '速い', 'テストが通る'] : ['動く', '十分に速い'],
    } as Parameters<typeof reviewQuestion>[2],
    [],
    { sections: [], questions: ids.map(designQuestion) },
  );

function judge(content: string, activeKinds: string[]) {
  const ids = [...content.matchAll(/"id": "([^"]+)"/g)].map((m) => m[1]);
  const variant = {
    outcome: 'answered' as const,
    reason: null,
    selections: ids.map((questionId) => ({
      questionId,
      selectedKey: questionId === 'criteria' ? 'adopt' : 'A',
      reason: 'r',
    })),
    text: '',
  };
  return judgeDelegationEligibility({
    activeKinds: new Set(activeKinds),
    pauseCause: 'criteria_review_question',
    questionKind: 'execution_continuation',
    content,
    shadow: {
      state: 'pending',
      questionSha256: createHash('sha256').update(content).digest('hex'),
      bodyTruncated: false,
      variants: { withKnowledge: variant, withoutKnowledge: variant },
    },
    task: { autoRunExcluded: false, stopping: false, themePaused: false },
    criteriaRevisionCurrent: true,
  });
}

const reasonOf = (content: string, activeKinds: string[]) => {
  const result = judge(content, activeKinds);
  return result.ok ? 'ok' : result.reason;
};
const BOTH = ['criteria_adoption', 'design_choice'];

describe('judgeDelegationEligibility: mixed questions', () => {
  test('場面1: 両方有効なら種類の一覧を返す', () => {
    expect(judge(mixedMd(), BOTH)).toMatchObject({ ok: true, category: 'mixed', kinds: BOTH });
  });

  test.each([['design_choice'], ['criteria_adoption']])(
    '場面2: 片方だけ有効なら委任しない (%s)',
    (only) => {
      expect(reasonOf(mixedMd(), [only])).toBe('kind_disabled');
    },
  );

  test('場面3: other を含む質問は委任しない', () => {
    const block = {
      kind: 'execution_continuation',
      questions: [designQuestion('design:d1'), designQuestion('split')],
    };
    const md = `# 質問\n\n\`\`\`json:options\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`;
    expect(reasonOf(md, [...BOTH, 'other'])).toBe('kind_not_delegable');
  });

  // NOTE: Until 2026-12-28 this was left to a person. The operator then let ラピ answer a
  // rewrite that changes a criterion from its own draft; the question still has no
  // recommendation, so the timeout keeps holding it (delegation-criteria-rewrite.test.ts).
  test('場面4: 推奨の無い条件の質問は、ラピの下書きの選択で委任する', () => {
    expect(reasonOf(mixedMd(['design:d1'], false), BOTH)).toBe('ok');
  });
});

const NOW = new Date('2026-12-04T12:00:00Z');
const OLD = new Date('2026-12-04T00:00:00Z');
const state = (category: DelegationKind): DelegationState => ({
  version: 1,
  category,
  state: 'active',
  activationId: `${category}-act`,
  activationTransitionId: 500,
  baseline: { bad: 0, total: 20, keys: [] },
  reason: null,
  at: OLD.toISOString(),
});
const KINDS = [
  { category: 'criteria_adoption', activationId: 'criteria_adoption-act' },
  { category: 'design_choice', activationId: 'design_choice-act' },
];
const row = (id: number, cause: string, toStatus: string, metadata = '{}'): TransitionRow => ({
  id,
  taskId: 9,
  cause,
  actor: 'system',
  fromStatus: null,
  toStatus,
  createdAt: OLD,
  metadata,
});

/** A bounced delegated answer of pause 600 whose mark is `mark`. */
function assess(
  category: DelegationKind,
  mark: object | null,
  audits: object[] = [],
): { key: string; outcome: string }[] {
  const answer = row(
    601,
    'question_resolved',
    'in_progress',
    JSON.stringify({ rapiDelegation: mark }),
  );
  const rows = [
    row(600, 'file_saved:question', 'awaiting_question'),
    answer,
    row(602, 'verify_repair', 'in_progress'),
  ];
  const tasks = new Map<number, TaskOutcomeSource>([
    [9, { transitions: rows, status: 'in_progress' }],
  ]);
  return assessDelegatedAnswers({
    category,
    state: state(category),
    marked: mark ? [answer] : [],
    audits: audits.map((a, i) => ({ id: i + 1, resultJson: JSON.stringify(a), createdAt: OLD })),
    tasks,
    now: NOW,
  });
}

const mixedMark = (kinds: unknown = KINDS) => ({
  v: 1,
  category: 'mixed',
  kinds,
  activationId: 'criteria_adoption-act',
  pauseTransitionId: 600,
  shadowActionId: 1,
});
const mixedAudit = (kinds: unknown = KINDS) => ({
  ...mixedMark(kinds),
  taskId: 9,
  appliedAt: OLD.toISOString(),
});
const EACH = ['criteria_adoption', 'design_choice'] as const;

describe('assessDelegatedAnswers: mixed answers', () => {
  test.each(EACH)('混ざった回答は %s に1件数える', (category) => {
    expect(assess(category, mixedMark(), [mixedAudit()])).toEqual([
      { key: 'pause:600', outcome: 'bad' },
    ]);
  });

  test.each([
    ['空', []],
    ['配列でない', 'design_choice'],
    ['起点が無い', [{ category: 'design_choice' }]],
    ['null の要素', [null]],
  ])('kinds が壊れた印は読めない扱いにする (%s)', (_name, kinds) => {
    for (const category of EACH) {
      expect(assess(category, mixedMark(kinds))).toEqual([
        { key: 'transition:601', outcome: 'unreadable' },
      ]);
    }
  });

  test('kinds の無い mixed の印と、mixed でないのに kinds を持つ印は読めない', () => {
    const { kinds: _omitted, ...noKinds } = mixedMark();
    for (const mark of [noKinds, { ...mixedMark(), category: 'design_choice' }]) {
      expect(assess('design_choice', mark)).toEqual([
        { key: 'transition:601', outcome: 'unreadable' },
      ]);
    }
  });

  test.each(EACH)('監査記録だけの混ざった回答を両種類に数える (%s)', (category) => {
    expect(assess(category, null, [mixedAudit()])).toEqual([
      { key: 'audit:1', outcome: 'unreadable' },
    ]);
  });

  test.each(EACH)('kinds が壊れた監査記録は読めない扱いにする (%s)', (category) => {
    expect(assess(category, null, [mixedAudit([])])).toEqual([
      { key: 'audit:1', outcome: 'unreadable' },
    ]);
  });

  test('起点が変わった種類には数えない', () => {
    const kinds = [{ category: 'criteria_adoption', activationId: 'old' }, KINDS[1]];
    expect(assess('criteria_adoption', mixedMark(kinds), [mixedAudit(kinds)])).toEqual([]);
    expect(assess('design_choice', mixedMark(kinds), [mixedAudit(kinds)])).toEqual([
      { key: 'pause:600', outcome: 'bad' },
    ]);
  });
});

const CRITERIA = KINDS[0];
const DESIGN = KINDS[1];
/** Lists that parse as arrays but do not name each delegable kind exactly once. */
const BROKEN_LISTS: [string, unknown[]][] = [
  ['design_choice だけ', [DESIGN]],
  ['criteria_adoption だけ', [CRITERIA]],
  ['criteria_adoption が2件で design_choice が欠落', [CRITERIA, CRITERIA]],
  ['古い起点が先頭の同種重複', [{ ...CRITERIA, activationId: 'old' }, CRITERIA, DESIGN]],
  ['other が混在', [CRITERIA, { category: 'other', activationId: 'x' }]],
  ['mixed が要素に混在', [DESIGN, { category: 'mixed', activationId: 'x' }]],
  ['種類が空白', [CRITERIA, { category: '  ', activationId: 'x' }]],
  ['起点が空白', [CRITERIA, { ...DESIGN, activationId: '  ' }]],
];

describe('assessDelegatedAnswers: inconsistent kind lists', () => {
  test.each(BROKEN_LISTS)('%s の印と監査記録は両種類で読めない扱いにする', (_name, kinds) => {
    for (const category of EACH) {
      expect(assess(category, mixedMark(kinds))).toEqual([
        { key: 'transition:601', outcome: 'unreadable' },
      ]);
      expect(assess(category, null, [mixedAudit(kinds)])).toEqual([
        { key: 'audit:1', outcome: 'unreadable' },
      ]);
    }
  });

  test('並びが逆でも正しい一覧は読める', () => {
    for (const category of EACH) {
      expect(assess(category, mixedMark([DESIGN, CRITERIA]))).toEqual([
        { key: 'pause:600', outcome: 'bad' },
      ]);
    }
  });
});
