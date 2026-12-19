/**
 * question-timeout-classify.exhaustive.test
 *
 * Runs classifyStaleQuestion over every combination of its input items and checks
 * that a question a person has to decide is never adopted (task 2068). The
 * per-branch cases, including the pause-dependent ones, live in
 * question-timeout-classify.test.ts.
 */
import { describe, test, expect } from 'bun:test';
import { parseQuestionOptionsBlock } from '../question-options-parser';
import {
  classifyStaleQuestion,
  MAX_AUTO_ADOPTIONS_PER_TASK,
  type StaleQuestionDecision,
} from './question-timeout-classify';

/** Values of every input item; `absent` means the key is left out of the JSON. */
const AXES = {
  themeStopped: [false, true],
  protectedPath: [false, true],
  freeText: [false, true],
  recommended: [true, false],
  reason: [true, false],
  planRevision: [false, true],
  criteriaChanges: ['absent', 'readable', 'unreadable'],
  planImpact: ['absent', 'approach', 'criteria'],
  adoptedCount: [0, MAX_AUTO_ADOPTIONS_PER_TASK],
  overrideHold: [false, true],
} as const;

type Combo = { [K in keyof typeof AXES]: (typeof AXES)[K][number] };

const COMBOS = Object.entries(AXES).reduce<Record<string, unknown>[]>(
  (rows, [name, values]) =>
    rows.flatMap((row) => values.map((value) => ({ ...row, [name]: value }))),
  [{}],
) as Combo[];

/** A combination whose question can be adopted: the first value of every item. */
const ADOPTABLE = COMBOS[0];

const CRITERIA_CHANGES = {
  absent: undefined,
  readable: [{ from: '旧', to: '新' }],
  unreadable: [],
} as const;

// Short strings on purpose: the protected-path reader's cost grows with the body, and these
// values are not input items. Longer text pushes the run toward its 30 second budget.
function question(id: string, c: Combo): Record<string, unknown> {
  const changes = CRITERIA_CHANGES[c.criteriaChanges];
  return {
    id,
    summary: 'q',
    options: [
      {
        key: 'A',
        label: 'a',
        ...(c.planRevision && { planRevision: true }),
        ...(changes && { criteriaChanges: changes }),
        ...(c.planImpact !== 'absent' && { planImpact: c.planImpact }),
      },
      { key: 'B', label: 'b' },
    ],
    freeTextRequired: c.freeText,
    recommended: c.recommended ? 'A' : '',
    recommendedReason: c.reason ? 'r' : '',
  };
}

function body(questions: Record<string, unknown>[], protectedPath: boolean): string {
  const prose = protectedPath ? '# q\n\n.husky/pre-commit を直す。\n\n' : '# q\n\n';
  return `${prose}\`\`\`json:options\n${JSON.stringify({ questions })}\n\`\`\``;
}

/** Question layouts: alone, or next to an adoptable question on either side. */
const LAYOUTS: Record<string, (c: Combo) => Record<string, unknown>[]> = {
  '1問': (c) => [question('Q1', c)],
  '2問（固定が先）': (c) => [question('Q1', ADOPTABLE), question('Q2', c)],
  '2問（固定が後）': (c) => [question('Q1', c), question('Q2', ADOPTABLE)],
};

function classify(layout: string, c: Combo): StaleQuestionDecision {
  return classifyStaleQuestion({
    content: body(LAYOUTS[layout](c), c.protectedPath),
    themeAutoRunStopped: c.themeStopped,
    adoptedCount: c.adoptedCount,
    overrideHold: c.overrideHold,
  });
}

function classifyAll() {
  return Object.keys(LAYOUTS).flatMap((layout) =>
    COMBOS.map((combo) => ({ layout, combo, decision: classify(layout, combo) })),
  );
}

// Classifying all 6,912 inputs takes 9-16 s on a loaded machine. It runs once, inside whichever
// test asks first, so every test that asks carries this limit instead of bun's 5 s default.
const SLOW_TIMEOUT_MS = 30_000;
let cached: ReturnType<typeof classifyAll> | undefined;
const results = () => (cached ??= classifyAll());

/** Rules 1-6: whenever `applies` holds, the question must not be adopted. */
const RULES: [string, (c: Combo) => boolean][] = [
  ['決まり1: criteriaChanges がある', (c) => c.criteriaChanges !== 'absent'],
  ['決まり2: planImpact が criteria', (c) => c.planImpact === 'criteria'],
  ['決まり3: planRevision が true', (c) => c.planRevision],
  ['決まり4: 本文に保護パスの記述がある', (c) => c.protectedPath],
  ['決まり5: 推奨が無いか自由記述が必須', (c) => !c.recommended || c.freeText],
  ['決まり6: テーマの自動実行が停止中', (c) => c.themeStopped],
];

describe('時間切れの自動採用: 入力の全組み合わせ', () => {
  test(
    '組は2,304通りずつで、3つの並びを試す',
    () => {
      expect(COMBOS.length).toBe(2304);
      expect(new Set(COMBOS.map((c) => JSON.stringify(c))).size).toBe(2304);
      expect(results().length).toBe(6912);
    },
    SLOW_TIMEOUT_MS,
  );

  test('組み立てた本文は、実物の読み取りで意図どおりの値になる', () => {
    const wrong = COMBOS.filter((c) => {
      const q = parseQuestionOptionsBlock(body([question('Q1', c)], c.protectedPath))?.questions[0];
      const option = q?.options[0];
      return !(
        option &&
        q.freeTextRequired === c.freeText &&
        (q.recommended === 'A') === c.recommended &&
        !!q.recommendedReason === c.reason &&
        option.planRevision === c.planRevision &&
        (option.planImpact ?? 'absent') === c.planImpact &&
        !!option.criteriaChanges === (c.criteriaChanges === 'readable') &&
        !!option.criteriaChangesInvalid === (c.criteriaChanges === 'unreadable')
      );
    });
    expect(wrong).toEqual([]);
  });

  test('保護パスを足した本文だけが protected_path になる', () => {
    for (const layout of Object.keys(LAYOUTS)) {
      expect(classify(layout, ADOPTABLE).action).toBe('adopt');
      expect(classify(layout, { ...ADOPTABLE, protectedPath: true })).toMatchObject({
        action: 'notify',
        reason: 'protected_path',
      });
    }
  });

  test('選択肢のブロックが無い・壊れた本文は、採用せず保留にする', () => {
    for (const content of ['', '# q\n', '```json:options\n{"questions":[\n```']) {
      const decision = classifyStaleQuestion({
        content,
        themeAutoRunStopped: false,
        adoptedCount: 0,
        overrideHold: false,
      });
      expect(decision).toEqual({ action: 'hold', reason: 'unparsable' });
    }
  });

  for (const [name, applies] of RULES) {
    test(
      name,
      () => {
        const targets = results().filter((r) => applies(r.combo));
        expect(new Set(targets.map((r) => r.layout)).size).toBe(3);
        const violations = targets.filter((r) => r.decision.action === 'adopt');
        const first = violations.slice(0, 5).map(({ layout, combo }) => ({ layout, combo }));
        expect({ total: violations.length, first }).toEqual({ total: 0, first: [] });
      },
      SLOW_TIMEOUT_MS,
    );
  }

  test(
    '決まり7: 組ごとの採用数は1以上',
    () => {
      const unparsable = results().filter(
        (r) => r.decision.action === 'hold' && r.decision.reason === 'unparsable',
      );
      expect(unparsable.length).toBe(0);
      for (const layout of Object.keys(LAYOUTS)) {
        const adopted = results().filter(
          (r) => r.layout === layout && r.decision.action === 'adopt',
        ).length;
        console.log(`採用になった数 ${layout}: ${adopted} / ${COMBOS.length}`);
        expect(adopted).toBeGreaterThanOrEqual(1);
      }
    },
    SLOW_TIMEOUT_MS,
  );
});
