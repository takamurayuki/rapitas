/**
 * roadmap-commit.category.sqlite.test
 *
 * The approved category becomes the new theme's category, against a real
 * SQLite database and through the real routes (scenes 2, 3, 5, 6 and 7 of
 * task 2325).
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-roadmap-category-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const createLogger = () => ({ info() {}, warn() {}, error() {}, debug() {} });
let message = '';
mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../config/logger', () => ({ createLogger, logger: createLogger() }));
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { messages: { content: string }[] }) => {
    message = o.messages[0]?.content ?? '';
    const reply = { themeChoice: { kind: 'new', name: '応用情報' }, steps: [{ title: 'a' }] };
    return { content: JSON.stringify(reply), tokensUsed: 0 };
  },
}));

const { commitRoadmap } = await import('./roadmap-commit');
const { assistantRoadmapRoutes } = await import('../../routes/ai/assistant-roadmap.routes');
type Choice = Parameters<typeof commitRoadmap>[0]['themeChoice'];

const theme = (category?: unknown) =>
  ({ kind: 'new', name: '応用情報', ...(category ? { category } : {}) }) as Choice;
const STEP = { title: '過去問を解く', description: '解く', acceptanceCriteria: ['1回解く'] };

const commit = (themeChoice: Choice) =>
  commitRoadmap({
    goal: '合格',
    themeChoice,
    projectChoice: { kind: 'none' },
    steps: [STEP],
  });
const post = async (path: string, body: unknown) => {
  const res = await assistantRoadmapRoutes.handle(
    new Request(`http://localhost/assistant/roadmap${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  expect(res.status).toBe(200);
  return res.json();
};
const commitOverHttp = (themeChoice: Choice) =>
  post('/commit', {
    confirmed: true,
    goal: '合格',
    themeChoice,
    projectChoice: { kind: 'none' },
    steps: [STEP],
  });
const themeOf = async (id: number | null) =>
  db.theme.findUniqueOrThrow({ where: { id: id as number }, include: { category: true } });
const categories = () => db.category.findMany({ orderBy: { id: 'asc' } });

const EXAM = { id: 10, name: '試験', icon: 'LampDesk', sortOrder: 4 };

beforeEach(async () => {
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.category.deleteMany();
  await db.category.create({
    data: { id: 2, name: '学習', isDefault: true, mode: 'learning', sortOrder: 1 },
  });
  await db.category.create({ data: EXAM });
});

afterAll(async () => {
  await db.$disconnect();
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // NOTE: Windows can keep the SQLite file locked a moment longer; the OS temp sweep gets it.
  }
});

const ENTRIES = [
  ['commitRoadmap', commit],
  ['POST /commit', commitOverHttp],
] as const;

describe.each(ENTRIES)('%s', (_name, send) => {
  test('場面2 既存のカテゴリの下に作る', async () => {
    const result = await send(theme({ kind: 'existing', id: 10, name: '試験' }));
    expect((await themeOf(result.themeId)).categoryId).toBe(10);
    expect(await categories()).toHaveLength(2);
  });

  test('場面3 新しいカテゴリを末尾に作ってその下に作る', async () => {
    const result = await send(theme({ kind: 'new', name: '資格', icon: 'Award' }));
    const made = await themeOf(result.themeId);
    expect(made.category).toMatchObject({
      name: '資格',
      icon: 'Award',
      mode: 'both',
      sortOrder: 5,
    });
    expect(made.isDevelopment).toBe(false);
    expect(await categories()).toHaveLength(3);
  });
});

describe('commitRoadmap edges', () => {
  test('場面4 一覧外はFolder', async () => {
    const result = await commit(theme({ kind: 'new', name: '資格', icon: 'Rocket' }));
    expect((await themeOf(result.themeId)).category?.icon).toBe('Folder');
  });

  test('場面5 同名は作らない', async () => {
    const before = await categories();
    for (const name of ['試験', ' 試験 ']) {
      const result = await commit(theme({ kind: 'new', name, icon: 'Award' }));
      expect((await themeOf(result.themeId)).categoryId).toBe(10);
    }
    expect(await categories()).toEqual(before);
  });

  test('場面6 存在しないidは学習', async () => {
    const result = await commit(theme({ kind: 'existing', id: 999 }));
    expect((await themeOf(result.themeId)).categoryId).toBe(2);
    expect(await categories()).toHaveLength(2);
  });

  test('空の名前は学習にする', async () => {
    const result = await commit(theme({ kind: 'new', name: '  ' }));
    expect((await themeOf(result.themeId)).categoryId).toBe(2);
    expect(await categories()).toHaveLength(2);
  });

  test('長い名前を切る', async () => {
    const result = await commit(theme({ kind: 'new', name: 'あ'.repeat(121) }));
    expect((await themeOf(result.themeId)).category?.name).toHaveLength(120);
  });

  test('学習が無ければカテゴリ無し', async () => {
    await db.category.delete({ where: { id: 2 } });
    const result = await commit(theme({ kind: 'existing', id: 999 }));
    expect((await themeOf(result.themeId)).categoryId).toBeNull();
  });

  test('category が無ければカテゴリ無しで作る', async () => {
    const result = await commit(theme());
    expect((await themeOf(result.themeId)).categoryId).toBeNull();
    expect(await categories()).toHaveLength(2);
  });

  test('場面7 既存テーマは件数不変', async () => {
    const existing = await db.theme.create({ data: { name: '既存' } });
    const before = await categories();
    const result = await commit({ kind: 'existing', id: existing.id });
    expect(result.themeId).toBe(existing.id);
    expect((await themeOf(result.themeId)).categoryId).toBeNull();
    expect(await categories()).toEqual(before);
  });
});

test('HTTPの下書きでカテゴリが文に入る', async () => {
  await db.category.create({ data: { id: 3, name: '読書' } });
  await db.theme.create({ data: { name: 'コンピューターサイエンス', categoryId: 3 } });
  const body = await post('/draft', { text: '応用情報に合格したい' });
  expect(message).toContain('読書 > コンピューターサイエンス');
  expect(message).toContain('- id=10 「試験」');
  expect(body.draft.themeChoice.category).toEqual({ kind: 'existing', id: 2, name: '学習' });
});
