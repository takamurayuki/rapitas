/**
 * proposal-outcome.test
 *
 * Fixes what counts as an edit: only the user's changes, never the additions the
 * server or a client makes by itself.
 */
import { describe, expect, test } from 'bun:test';
import {
  compareRoadmapProposal,
  compareTaskProposal,
  summarizeRoadmapSteps,
  summarizeTaskProposal,
} from './proposal-outcome';

const FIXED = ['テストが通る', '300行以内'];
const proposal = summarizeTaskProposal(
  { title: '設定を直す', description: '素の説明', acceptanceCriteria: ['A が動く', 'B が動く'] },
  { description: '監督向けの説明', fixedCriteria: FIXED },
);

const cases: [string, Parameters<typeof compareTaskProposal>[1], string, string[]][] = [
  [
    'そのまま',
    {
      title: '設定を直す',
      description: '監督向けの説明',
      acceptanceCriteria: ['A が動く', 'B が動く'],
    },
    'adopted_as_is',
    [],
  ],
  [
    'モバイルの素の説明',
    { title: '設定を直す', description: '素の説明', acceptanceCriteria: ['A が動く', 'B が動く'] },
    'adopted_as_is',
    [],
  ],
  [
    '固定条件だけ付く',
    {
      title: '設定を直す',
      description: '素の説明',
      acceptanceCriteria: ['A が動く', 'B が動く', ...FIXED],
    },
    'adopted_as_is',
    [],
  ],
  [
    'タイトル変更',
    { title: '設定を消す', description: '素の説明', acceptanceCriteria: ['A が動く', 'B が動く'] },
    'adopted_edited',
    ['title'],
  ],
  [
    '説明変更',
    {
      title: '設定を直す',
      description: '書き換えた',
      acceptanceCriteria: ['A が動く', 'B が動く'],
    },
    'adopted_edited',
    ['description'],
  ],
  [
    '条件を削除',
    { title: '設定を直す', description: '素の説明', acceptanceCriteria: ['A が動く'] },
    'adopted_edited',
    ['criteria'],
  ],
  [
    '条件を追加',
    {
      title: '設定を直す',
      description: '素の説明',
      acceptanceCriteria: ['A が動く', 'B が動く', 'C'],
    },
    'adopted_edited',
    ['criteria'],
  ],
  [
    '条件を言い換え',
    { title: '設定を直す', description: '素の説明', acceptanceCriteria: ['A が動く', 'B が速い'] },
    'adopted_edited',
    ['criteria'],
  ],
  [
    '人の確認欄へ分けて送る',
    {
      title: '設定を直す',
      description: '素の説明',
      acceptanceCriteria: ['A が動く'],
      userAcceptanceChecks: ['B が動く'],
    },
    'adopted_as_is',
    [],
  ],
];

describe('compareTaskProposal', () => {
  test.each(cases)('%s', (_name, sent, outcome, changed) => {
    expect(compareTaskProposal(proposal, sent)).toEqual({ outcome, changed });
  });
});

describe('roadmap comparison', () => {
  const steps = [
    { title: '一歩目', description: '', acceptanceCriteria: ['X'] },
    { title: '二歩目', description: '## 完了条件\n- Y\n- Z\n' },
  ];
  const shown = { steps: summarizeRoadmapSteps(steps) };

  test('summary falls back to the description checklist', () => {
    expect(shown.steps[1].criteria).toEqual(['Y', 'Z']);
  });
  test('unchanged is adopted as is', () => {
    expect(compareRoadmapProposal(shown, summarizeRoadmapSteps(steps)).outcome).toBe(
      'adopted_as_is',
    );
  });
  test('dropping a criterion is an edit', () => {
    const sent = summarizeRoadmapSteps([
      steps[0],
      { ...steps[1], description: '## 完了条件\n- Y\n' },
    ]);
    expect(compareRoadmapProposal(shown, sent)).toEqual({
      outcome: 'adopted_edited',
      changed: ['step1.criteria'],
    });
  });
  test('a removed step is an edit', () => {
    const sent = summarizeRoadmapSteps([steps[0]]);
    expect(compareRoadmapProposal(shown, sent).changed).toContain('stepCount');
  });
});

describe('boundaries of the comparison', () => {
  test('an emptied description is an edit when the card had no supervisor version', () => {
    const plain = summarizeTaskProposal({
      title: 't',
      description: '元の説明',
      acceptanceCriteria: ['A'],
    });
    expect(compareTaskProposal(plain, { title: 't', acceptanceCriteria: ['A'] })).toEqual({
      outcome: 'adopted_edited',
      changed: ['description'],
    });
  });

  const many = Array.from({ length: 10 }, (_, i) => `条件${i}`);
  const long = summarizeTaskProposal(
    { title: 't', description: 'd', acceptanceCriteria: many },
    { description: 'd', fixedCriteria: FIXED },
  );
  const base = { title: 't', description: 'd' };

  test('a list cut to the filing cap after the fixed criteria is not an edit', () => {
    const sent = [...FIXED, ...many.slice(0, 8)];
    expect(compareTaskProposal(long, { ...base, acceptanceCriteria: sent }).outcome).toBe(
      'adopted_as_is',
    );
  });

  test('dropping one more than the cap forces is an edit', () => {
    const sent = [...FIXED, ...many.slice(0, 7)];
    expect(compareTaskProposal(long, { ...base, acceptanceCriteria: sent }).outcome).toBe(
      'adopted_edited',
    );
  });

  test('swapping a kept criterion for a new one is an edit', () => {
    const sent = [...FIXED, ...many.slice(0, 7), '別の条件'];
    expect(compareTaskProposal(long, { ...base, acceptanceCriteria: sent }).outcome).toBe(
      'adopted_edited',
    );
  });
});
