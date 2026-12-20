/**
 * plan-question-heavy-option tests
 *
 * Which recommended options count as heavy (schema, protected path, new
 * dependency), which look alike but do not, and the human-hold marker.
 */
import { describe, expect, test } from 'bun:test';
import type { ParsedQuestionBlock } from './question-options-parser';
import {
  buildHumanHoldNote,
  findHeavyRecommendations,
  readHumanHoldQuestionIds,
} from './plan-question-heavy-option';

function block(label: string, consequence = ''): ParsedQuestionBlock {
  return {
    questions: [
      {
        id: 'Q1',
        summary: 's',
        options: [
          { key: 'A', label, consequence },
          { key: 'B', label: '既存コードを流用する' },
        ],
        freeTextRequired: false,
        freeTextReason: null,
        recommended: 'A',
        recommendedReason: 'r',
      },
    ],
  };
}

const kindsOf = (label: string, consequence = '') =>
  findHeavyRecommendations(block(label, consequence)).flatMap((h) => h.kinds);

describe('findHeavyRecommendations', () => {
  test.each([
    ['`prisma/schema/github.prisma` に追記する', 'schema'],
    ['github.prisma に項目を足す', 'schema'],
    ['新しいテーブルを作る', 'schema'],
    ['`createdVia` カラムの追加', 'schema'],
    ['スキーマを変更する', 'schema'],
    ['マイグレーションを書く', 'schema'],
    ['Add a column to the mirror', 'schema'],
    ['services/workflow/phase-critic.ts を直す', 'protectedPath'],
    ['保護パスを変更する', 'protectedPath'],
    ['Edit a protected file', 'protectedPath'],
    ['zod のパッケージを追加する', 'dependency'],
    ['新しい依存を導入する', 'dependency'],
    ['`bun add zod` で入れる', 'dependency'],
    ['package.json の dependencies に zod を書く', 'dependency'],
    ['Add a new dependency', 'dependency'],
    ['列を追加しないと満たせないので追加する', 'schema'],
    ['列を追加するが影響はない', 'schema'],
    ['列は追加しないが、テーブルを新設する', 'schema'],
  ])('%s is heavy (%s)', (text, kind) => {
    expect(kindsOf(text)).toContain(kind as never);
  });

  test('reads the consequence of the recommended option (the task 1537 shape)', () => {
    expect(
      findHeavyRecommendations(block('PR の作成経路を記録する', 'PR のミラーに列を追加する')),
    ).toEqual([{ questionId: 'Q1', key: 'A', kinds: ['schema'] }]);
  });

  test.each([
    '列は追加しない',
    'スキーマ変更なし',
    'スキーマの変更は不要',
    '列の追加は必要ない',
    '依存を追加せずに実装する',
    '新しい依存は追加しない',
    'マイグレーション不要',
    '保護パスに触れない',
    'prisma/schema/ は触れない',
    'prisma/schema/github.prisma は変更せず読むだけにする',
    'No schema change',
    'without adding a new dependency',
    'A new table is not needed',
    '配列を追加する',
    '行列を追加する',
    'タスクの依存を追加する',
    '既存コードを流用する',
    '',
  ])('%s is not heavy', (text) => {
    expect(findHeavyRecommendations(block(text))).toEqual([]);
  });

  test('ignores a heavy option that is not the recommended one', () => {
    const b = block('既存コードを流用する');
    b.questions[0]!.options[1] = { key: 'B', label: '列を追加する' };
    expect(findHeavyRecommendations(b)).toEqual([]);
  });

  test('ignores a question without a matching recommended option', () => {
    const b = block('列を追加する');
    b.questions[0]!.recommended = '';
    expect(findHeavyRecommendations(b)).toEqual([]);
  });

  test('reports only the heavy question of several', () => {
    const b = block('列を追加する');
    b.questions.push({ ...b.questions[0]!, id: 'Q2', recommended: 'B' });
    expect(findHeavyRecommendations(b).map((h) => h.questionId)).toEqual(['Q1']);
  });
});

describe('human-hold marker', () => {
  test('the note round-trips the held question ids', () => {
    const note = buildHumanHoldNote([
      { questionId: 'Q1', key: 'A', kinds: ['schema'] },
      { questionId: 'Q2', key: 'B', kinds: ['dependency'] },
    ]);
    expect(note).toContain('<!-- rapitas:human-hold {"questionIds":["Q1","Q2"]} -->');
    expect([...readHumanHoldQuestionIds(`# 質問\n${note}`)]).toEqual(['Q1', 'Q2']);
  });

  test.each([
    '',
    '# 質問',
    '<!-- rapitas:human-hold {broken} -->',
    '<!-- rapitas:human-hold {"questionIds":"Q1"} -->',
    '<!-- rapitas:human-hold null -->',
  ])('ignores an absent or broken marker: %s', (content) => {
    expect(readHumanHoldQuestionIds(content).size).toBe(0);
  });
});

describe('criteriaChanges の to（task 2059）', () => {
  test('to の文言が重ければ重い推奨案にする', () => {
    const b = block('条件を直す');
    b.questions[0]!.options[0]!.criteriaChanges = [{ from: '列を追加しない', to: '列を追加する' }];
    expect(findHeavyRecommendations(b)).toMatchObject([{ kinds: ['schema'] }]);
  });

  test('from の文言は見ない', () => {
    const b = block('条件を直す');
    b.questions[0]!.options[0]!.criteriaChanges = [{ from: '列を追加する', to: '一覧を出す' }];
    expect(findHeavyRecommendations(b)).toEqual([]);
  });
});
