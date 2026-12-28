/**
 * roadmap-draft.category.test
 *
 * The draft sees each theme's category, and settles the category a new theme
 * would go under (scenes 1 and 4 of task 2325 and their edges).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: { userSettings: { findFirst: async () => null } },
}));
let reply = '{}';
let message = '';
let system = '';
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { systemPrompt?: string; messages: { content: string }[] }) => {
    system = o.systemPrompt ?? '';
    message = o.messages[0]?.content ?? '';
    return { content: reply, tokensUsed: 0 };
  },
}));
mock.module('../system/rapi-profile-store', () => ({
  MAX_RAPI_PROFILE_LENGTH: 1200,
  readRapiProfile: async () => null,
  writeRapiProfile: async () => {},
  readRapiCharacter: async () => null,
  writeRapiCharacter: async () => {},
}));

const { draftRoadmap } = await import('./roadmap-draft');

const READING = { id: 3, name: '読書', isDefault: false, mode: 'both' };
const EXAM = { id: 10, name: '試験', isDefault: false, mode: 'both' };
const LEARNING = { id: 2, name: '学習', isDefault: true, mode: 'learning' };
const CATEGORIES = [LEARNING, READING, EXAM];
const THEMES = [{ id: 1, name: 'コンピューターサイエンス', categoryId: 3, categoryName: '読書' }];

const draft = async (themeChoice: unknown, categories: typeof CATEGORIES = CATEGORIES) => {
  reply = JSON.stringify({
    goal: '応用情報に合格',
    themeChoice,
    projectChoice: { kind: 'none', reason: '' },
    steps: [{ title: '過去問を解く', action: '解く', done: ['1回解く'] }],
  });
  const world = { themes: THEMES, projects: [], categories };
  return draftRoadmap('応用情報に合格したい', world);
};
const fresh = (category?: unknown) => ({
  kind: 'new',
  name: '応用情報',
  reason: '',
  ...(category === undefined ? {} : { category }),
});
const categoryOf = async (themeChoice: unknown, categories?: typeof CATEGORIES) => {
  const result = await draft(themeChoice, categories);
  return (result?.themeChoice as { category?: unknown }).category;
};
const LEARNING_CHOICE = { kind: 'existing', id: 2, name: '学習' };

beforeEach(() => {
  message = '';
  system = '';
});

describe('what the model is shown', () => {
  test('場面1 テーマはカテゴリ名つきで指示の文に入る', async () => {
    await draft({ kind: 'existing', id: 1 });
    expect(message).toContain('読書 > コンピューターサイエンス');
    expect(message).toContain(
      '既存のカテゴリ:\n- id=2 「学習」\n- id=3 「読書」\n- id=10 「試験」',
    );
    expect(system).toContain('カテゴリが作業の種類に合わないテーマには置かない');
    expect(system).toContain('GraduationCap');
  });

  test('カテゴリが無ければ付けない', async () => {
    reply = JSON.stringify({ themeChoice: fresh(), steps: [{ title: 'a' }] });
    const result = await draftRoadmap('x', {
      themes: [{ id: 1, name: '雑務' }],
      projects: [],
      categories: [],
    });
    expect(message).toContain('- id=1 「雑務」');
    expect(message).not.toContain('既存のカテゴリ');
    expect(result?.themeChoice).not.toHaveProperty('category');
  });
});

describe('the category of the proposed theme', () => {
  test('既存のカテゴリはその名前を持つ', async () => {
    expect(await categoryOf(fresh({ kind: 'existing', id: 10 }))).toEqual({
      kind: 'existing',
      id: 10,
      name: '試験',
    });
  });

  test('既存テーマはそのテーマのカテゴリを持つ', async () => {
    expect(await categoryOf({ kind: 'existing', id: 1 })).toEqual({
      kind: 'existing',
      id: 3,
      name: '読書',
    });
  });

  test('場面4 一覧外はFolder', async () => {
    for (const icon of ['Rocket', 'award', undefined]) {
      expect(await categoryOf(fresh({ kind: 'new', name: '資格', icon }))).toEqual({
        kind: 'new',
        name: '資格',
        icon: 'Folder',
      });
    }
    expect(await categoryOf(fresh({ kind: 'new', name: '資格', icon: 'Award' }))).toMatchObject({
      icon: 'Award',
    });
  });

  test('省略と架空idは学習にする', async () => {
    for (const raw of [undefined, null, 'x', { kind: 'existing', id: 999 }, { kind: 'other' }]) {
      expect(await categoryOf(fresh(raw))).toEqual(LEARNING_CHOICE);
    }
  });

  test('空の名前は学習にする', async () => {
    expect(await categoryOf(fresh({ kind: 'new', name: '  ', icon: 'Award' }))).toEqual(
      LEARNING_CHOICE,
    );
  });

  test('長い名前を切る', async () => {
    const category = await categoryOf(fresh({ kind: 'new', name: 'あ'.repeat(121) }));
    expect((category as { name: string }).name).toHaveLength(120);
  });

  test('場面5 前後の空白を除いて同名なら既存にする', async () => {
    expect(await categoryOf(fresh({ kind: 'new', name: ' 試験 ', icon: 'Award' }))).toEqual({
      kind: 'existing',
      id: 10,
      name: '試験',
    });
  });

  test('学習が無ければカテゴリ無し', async () => {
    expect(await categoryOf(fresh(), [READING, EXAM])).toBeUndefined();
  });
});
