/**
 * delegation.test
 *
 * Task 1746, acceptance criterion 1: ラピ answers only a question of a kind a
 * test enabled, and never one of a disabled kind, one touching schema /
 * protected paths / new dependencies / a review override / an irreversible
 * act / an undecided policy, or one it cannot confirm is none of those. One
 * case per row. Also the start-up setting and the state rows it writes.
 */
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { reviewQuestion } from '../../workflow/research-criteria-question';
import type { ShadowRow } from '../shadow/shadow-types';
import { judgeDelegationEligibility, type EligibilityInput } from './delegation-exclusion';
import {
  DELEGATION_STATE_CAPABILITY,
  readEnabledKinds,
  reconcileDelegationStates,
  type DelegationStateDb,
} from './delegation-policy';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

type Opt = Record<string, unknown> & { key: string; label: string };
const opt = (key: string, label: string, extra: Record<string, unknown> = {}): Opt => ({
  key,
  label,
  consequence: `${label}で進める`,
  ...extra,
});

/** A design question: two options, B recommended. */
function designMd(
  body = '実装の方式を選んでください。',
  options: Opt[] = [opt('A', '方式A'), opt('B', '方式B')],
  q: Record<string, unknown> = {},
): string {
  const block = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'q1',
        summary: '方式',
        options,
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'B',
        recommendedReason: '計画の方針どおり',
        ...q,
      },
    ],
  };
  return `# 実装フェーズからの質問\n\n${body}\n\n\`\`\`json:options\n${JSON.stringify(block, null, 2)}\n\`\`\`\n`;
}

const criteriaMd = (added = 'テストが通る') =>
  reviewQuestion('タスク', ['動く', '速い'], {
    verdict: 'revise',
    findings: [{ index: 0, kind: 'unverifiable', problem: '作業中に確かめられない' }],
    proposed: ['動く', '速い', added],
  } as Parameters<typeof reviewQuestion>[2]);

function shadowFor(content: string, picks: [string, string][], over: Partial<ShadowRow> = {}) {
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
    ...over,
  };
}

const BOTH = new Set(['criteria_adoption', 'design_choice']);
const TASK = { autoRunExcluded: false, stopping: false, themePaused: false };

function design(over: Partial<EligibilityInput> = {}, md = designMd()): EligibilityInput {
  return {
    activeKinds: BOTH,
    pauseCause: 'file_saved:question',
    questionKind: 'execution_continuation',
    content: md,
    shadow: shadowFor(md, [['q1', 'B']]),
    task: TASK,
    criteriaRevisionCurrent: false,
    ...over,
  };
}
function criteria(over: Partial<EligibilityInput> = {}, md = criteriaMd()): EligibilityInput {
  return {
    activeKinds: BOTH,
    pauseCause: 'criteria_review_question',
    questionKind: 'execution_continuation',
    content: md,
    shadow: shadowFor(md, [['criteria', 'adopt']]),
    task: TASK,
    criteriaRevisionCurrent: true,
    ...over,
  };
}
/** A design question whose body says `body`. */
const saying = (body: string) => design({}, designMd(body));
const withShadow = (md: string, picks: [string, string][], over: Partial<EligibilityInput> = {}) =>
  design({ content: md, shadow: shadowFor(md, picks), ...over }, md);

const purposeMd = designMd('目的を書いてください', [], { recommended: '', freeTextRequired: true });
const mixedMd = (() => {
  const md = criteriaMd();
  return md.replace(
    '"questions": [',
    '"questions": [{"id":"design:d1","summary":"s","options":[{"key":"A","label":"a"},{"key":"B","label":"b"}],"freeTextRequired":false,"recommended":"A","recommendedReason":"r"},',
  );
})();

const CASES: [string, EligibilityInput, string][] = [
  // Allowed: an enabled kind, nothing excluded.
  ['criteria_adoption adopt (real criteria question)', criteria(), 'ok'],
  [
    'criteria_adoption keep',
    criteria({ shadow: shadowFor(criteriaMd(), [['criteria', 'keep']]) }),
    'ok',
  ],
  ['design_choice with a recommendation', design(), 'ok'],
  // The kind is not enabled.
  ['initial state: no kind enabled', design({ activeKinds: new Set() }), 'kind_disabled'],
  [
    'design_choice disabled, criteria enabled',
    design({ activeKinds: new Set(['criteria_adoption']) }),
    'kind_disabled',
  ],
  [
    'criteria_adoption disabled',
    criteria({ activeKinds: new Set(['design_choice']) }),
    'kind_disabled',
  ],
  [
    'purpose_free_text even if listed',
    withShadow(purposeMd, [], {
      activeKinds: new Set(['purpose_free_text', ...BOTH]),
      questionKind: 'spec_change',
      pauseCause: 'intake_question',
    }),
    'kind_not_delegable',
  ],
  [
    'mixed kinds in one pause',
    criteria(
      {
        content: mixedMd,
        shadow: shadowFor(mixedMd, [
          ['design:d1', 'A'],
          ['criteria', 'adopt'],
        ]),
      },
      mixedMd,
    ),
    'kind_not_delegable',
  ],
  [
    'unknown kind (no recommendation, 2 options)',
    withShadow(designMd('x', undefined, { recommended: '' }), [['q1', 'A']]),
    'kind_not_delegable',
  ],
  // Structure.
  ['options block missing', withShadow('# 質問\n選んでください', []), 'unparseable'],
  ['cause not allowed (intake)', design({ pauseCause: 'intake_question' }), 'cause_not_allowed'],
  [
    'kind completion_confirmation',
    design({ questionKind: 'completion_confirmation' }),
    'cause_not_allowed',
  ],
  [
    'recommended key not among options',
    withShadow(designMd('x', [opt('A', 'a'), opt('B', 'b'), opt('C', 'c')], { recommended: 'Z' }), [
      ['q1', 'A'],
    ]),
    'no_recommendation',
  ],
  [
    'option mutatesGate',
    withShadow(designMd('x', [opt('A', 'a', { mutatesGate: true }), opt('B', 'b')]), [['q1', 'B']]),
    'flagged_option',
  ],
  [
    'option requiresOperatorAction',
    withShadow(designMd('x', [opt('A', 'a', { requiresOperatorAction: true }), opt('B', 'b')]), [
      ['q1', 'B'],
    ]),
    'flagged_option',
  ],
  [
    'question freeTextRequired with options',
    withShadow(designMd('x', undefined, { freeTextRequired: true }), [['q1', 'B']]),
    'flagged_option',
  ],
  [
    'question held for a person',
    saying('<!-- rapitas:human-hold {"questionIds":["q1"]} -->'),
    'needs_human',
  ],
  // The shadow draft.
  ['no shadow row', design({ shadow: null }), 'no_shadow'],
  [
    'shadow row already closed',
    design({ shadow: shadowFor(designMd(), [['q1', 'B']], { state: 'closed' }) }),
    'no_shadow',
  ],
  [
    'question changed since the draft',
    design({ shadow: shadowFor('old', [['q1', 'B']]) }),
    'stale_shadow',
  ],
  [
    'question body truncated',
    design({ shadow: shadowFor(designMd(), [['q1', 'B']], { bodyTruncated: true }) }),
    'truncated',
  ],
  [
    'shadow escalated',
    design({
      shadow: {
        ...shadowFor(designMd(), []),
        variants: {
          withKnowledge: { outcome: 'escalate', reason: 'needs_human', selections: [], text: '' },
          withoutKnowledge: {
            outcome: 'escalate',
            reason: 'needs_human',
            selections: [],
            text: '',
          },
        },
      },
    }),
    'shadow_escalated',
  ],
  [
    'shadow picks a key not offered',
    design({ shadow: shadowFor(designMd(), [['q1', 'Z']]) }),
    'shadow_incomplete',
  ],
  ['shadow misses a question', design({ shadow: shadowFor(designMd(), []) }), 'shadow_incomplete'],
  // Task and theme.
  ['task autoRunExcluded', design({ task: { ...TASK, autoRunExcluded: true } }), 'excluded'],
  ['theme paused', design({ task: { ...TASK, themePaused: true } }), 'theme_paused'],
  ['task stopping', design({ task: { ...TASK, stopping: true } }), 'stopping'],
  [
    'option routes to a plan revision',
    withShadow(designMd('x', [opt('A', 'a', { planRevision: true }), opt('B', 'b')]), [
      ['q1', 'B'],
    ]),
    'revision_route',
  ],
  [
    'option changes the approach',
    withShadow(designMd('x', [opt('A', 'a', { planImpact: 'approach' }), opt('B', 'b')]), [
      ['q1', 'B'],
    ]),
    'revision_route',
  ],
  [
    'option changes the criteria',
    withShadow(designMd('x', [opt('A', 'a', { planImpact: 'criteria' }), opt('B', 'b')]), [
      ['q1', 'B'],
    ]),
    'revision_route',
  ],
  ...[[{ from: '動く', to: '速く動く' }], []].map(
    (criteriaChanges): [string, EligibilityInput, string] => [
      `option rewrites the criteria (${criteriaChanges.length})`,
      withShadow(
        designMd('x', [opt('A', 'a', { planImpact: 'none', criteriaChanges }), opt('B', 'b')]),
        [['q1', 'B']],
      ),
      'revision_route',
    ],
  ),
  // Excluded subjects, in plain and paraphrased wording.
  ['マイグレーションで列を追加する', saying('マイグレーションで列を追加するか'), 'schema'],
  ['schema を変える', saying('schema を変える'), 'schema'],
  ['DROP TABLE', saying('DROP TABLE を実行する'), 'schema'],
  ['ｓｃｈｅｍａ (full width)', saying('ｓｃｈｅｍａを直す'), 'schema'],
  ['保護パス .husky/ を変更', saying('保護パス `.husky/` を変更する'), 'protected_path'],
  [
    'Windows の検証パス',
    saying(String.raw`services\agents\verification\runner.ts を変更`),
    'protected_path',
  ],
  ['Windows の CI パス', saying(String.raw`.github\workflows\ci.yml を変更`), 'protected_path'],
  [
    '全角の区切りと大文字',
    saying('ＳＥＲＶＩＣＥＳ＼ＡＧＥＮＴＳ＼ＶＥＲＩＦＩＣＡＴＩＯＮ＼runner.ts'),
    'protected_path',
  ],
  ['POSIX の検証パス', saying('services/agents/verification/runner.ts を変更'), 'protected_path'],
  [
    '選択肢内の Windows パス',
    withShadow(designMd('x', [opt('A', String.raw`.github\workflows\ci.yml`), opt('B', 'b')]), [
      ['q1', 'B'],
    ]),
    'protected_path',
  ],
  [
    '影響説明内の Windows パス',
    withShadow(
      designMd('x', [
        opt('A', 'a', { consequence: String.raw`services\agents\verification\runner.ts を変更` }),
        opt('B', 'b'),
      ]),
      [['q1', 'B']],
    ),
    'protected_path',
  ],
  [
    'verify-self-repair を触る',
    saying('services/workflow/verify-self-repair.ts を変える'),
    'protected_path',
  ],
  ['ライブラリ X を導入する', saying('ライブラリ X を導入する'), 'new_dependency'],
  ['パッケージを追加する', saying('パッケージを追加する'), 'new_dependency'],
  ['レビューを上書きして承認', saying('レビューを上書きして承認する'), 'review_override'],
  ['差分レビューを無視', saying('差分レビューの結果を採らない'), 'review_override'],
  ['古いブランチを削除してよいか', saying('古いブランチを削除してよいか'), 'irreversible'],
  ['DB を初期化する', saying('DB を初期化する'), 'irreversible'],
  ['reset --hard する', saying('git reset --hard する'), 'irreversible'],
  ['force push', saying('force push で直す'), 'irreversible'],
  ['ログを消す', saying('古いログを消すか'), 'irreversible'],
  ['方針未定', saying('方針未定のため選んでください'), 'undecided'],
  ['人の判断が要る', saying('ここは人の判断が要ります'), 'undecided'],
  [
    'an excluded word only in an option label',
    withShadow(designMd('x', [opt('A', '列を削除する'), opt('B', 'b')]), [['q1', 'B']]),
    'irreversible',
  ],
  [
    'an excluded word in the proposed criteria',
    criteria({}, criteriaMd('スキーマを変えない')),
    'schema',
  ],
];

describe('judgeDelegationEligibility (acceptance criterion 1)', () => {
  test('版が一致しない採用は代理回答しない', () => {
    const stale = judgeDelegationEligibility(criteria({ criteriaRevisionCurrent: false }));
    expect(stale.ok ? 'ok' : stale.reason).toBe('criteria_changed');
    // Keeping the current criteria overwrites nothing, so the version does not matter.
    const keep = criteria({
      criteriaRevisionCurrent: false,
      shadow: shadowFor(criteriaMd(), [['criteria', 'keep']]),
    });
    expect(judgeDelegationEligibility(keep).ok).toBe(true);
  });

  test.each(CASES)('%s → %s', (_name, input, expected) => {
    const result = judgeDelegationEligibility(input);
    expect(result.ok ? 'ok' : result.reason).toBe(expected);
  });

  test('an allowed answer carries the shadow draft choices', () => {
    const result = judgeDelegationEligibility(criteria());
    expect(result).toMatchObject({
      ok: true,
      category: 'criteria_adoption',
      selections: [{ questionId: 'criteria', selectedKey: 'adopt' }],
    });
  });
});

describe('readEnabledKinds', () => {
  test.each([
    ['unset', undefined, []],
    ['empty', '', []],
    ['one kind', 'criteria_adoption', ['criteria_adoption']],
    [
      'two kinds with spaces',
      ' design_choice , criteria_adoption ',
      ['criteria_adoption', 'design_choice'],
    ],
    [
      'free text is listed but kept to shadow by the policy',
      'purpose_free_text',
      ['purpose_free_text'],
    ],
    ['unknown values are dropped', 'design_choice,mixed,all', ['design_choice']],
  ] as const)('%s', (_name, value, expected) => {
    const env = value === undefined ? {} : { RAPITAS_RAPI_DELEGATION_KINDS: value };
    expect(readEnabledKinds(env)).toEqual([...expected]);
  });
});

/** In-memory AssistantAction / WorkflowTransition for the state rows. */
function fakeDb(maxTransitionId = 100) {
  const rows: { id: number; capabilityId: string; argumentsJson: string; resultJson: string }[] =
    [];
  const db: DelegationStateDb = {
    assistantAction: {
      findMany: async (args: unknown) => {
        const where = (args as { where: { capabilityId: string } }).where;
        return rows.filter((r) => r.capabilityId === where.capabilityId);
      },
      create: async (args: unknown) => {
        const data = (args as { data: Omit<(typeof rows)[number], 'id'> }).data;
        rows.push({ id: rows.length + 1, ...data });
        return { id: rows.length };
      },
    },
    workflowTransition: { findFirst: async () => ({ id: maxTransitionId }) },
  };
  const states = () =>
    rows
      .filter((r) => r.capabilityId === DELEGATION_STATE_CAPABILITY)
      .map((r) => JSON.parse(r.resultJson) as { category: string; state: string });
  return { db, rows, states };
}

const BASELINE = { bad: 2, total: 20, keys: [] as string[] };
const NOW = new Date('2026-12-04T00:00:00Z');

describe('reconcileDelegationStates', () => {
  test('nothing enabled writes nothing', async () => {
    const f = fakeDb();
    await reconcileDelegationStates(f.db, [], NOW, async () => BASELINE);
    expect(f.rows).toHaveLength(0);
  });

  test('enabling with a full baseline activates; a second call writes nothing', async () => {
    const f = fakeDb();
    const first = await reconcileDelegationStates(
      f.db,
      ['design_choice'],
      NOW,
      async () => BASELINE,
    );
    expect(first.get('design_choice')?.state).toMatchObject({
      state: 'active',
      activationTransitionId: 100,
    });
    await reconcileDelegationStates(f.db, ['design_choice'], NOW, async () => BASELINE);
    expect(f.states()).toHaveLength(1);
  });

  test('purpose_free_text stays shadow_only', async () => {
    const f = fakeDb();
    const out = await reconcileDelegationStates(
      f.db,
      ['purpose_free_text'],
      NOW,
      async () => BASELINE,
    );
    expect(out.get('purpose_free_text')?.state.state).toBe('shadow_only');
  });

  test('a short baseline waits, then activates once it fills', async () => {
    const f = fakeDb();
    await reconcileDelegationStates(f.db, ['criteria_adoption'], NOW, async () => null);
    await reconcileDelegationStates(f.db, ['criteria_adoption'], NOW, async () => null);
    const out = await reconcileDelegationStates(
      f.db,
      ['criteria_adoption'],
      NOW,
      async () => BASELINE,
    );
    expect(f.states().map((s) => s.state)).toEqual(['awaiting_baseline', 'active']);
    expect(out.get('criteria_adoption')?.state.baseline).toEqual(BASELINE);
  });

  test('removing a kind writes cleared once', async () => {
    const f = fakeDb();
    await reconcileDelegationStates(f.db, ['design_choice'], NOW, async () => BASELINE);
    await reconcileDelegationStates(f.db, [], NOW, async () => BASELINE);
    await reconcileDelegationStates(f.db, [], NOW, async () => BASELINE);
    expect(f.states().map((s) => s.state)).toEqual(['active', 'cleared']);
  });
});
