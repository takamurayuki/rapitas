/**
 * assistant-preferences.routes.test
 *
 * The user's list / confirm / correct / remove over HTTP, against real SQLite.
 * A removed preference must stay out of the list and out of ラピ's prompt, even
 * when a later or interleaved confirm / correct arrives.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';
import { closeDb, db } from '../../services/supervision/answer-records/answer-record.fixture';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../services/memory/rag/search', () => ({
  vectorSearch: async () => [],
  searchKnowledge: async () => [],
}));

const { errorHandler } = await import('../../middleware/error-handler');
const { assistantPreferencesRoutes } = await import('./assistant-preferences.routes');
const { confirmPreference, correctPreference, createPreferenceCandidate, rejectPreference } =
  await import('../../services/assistant/preferences/preference-store');
const { buildCompanionContext } = await import('../../services/assistant/companion-context');

const app = new Elysia().use(errorHandler).use(assistantPreferencesRoutes);
const TEXT = '好みマーカー: 朝に実装をまとめたい';
const NEXT = '直した後: 夜は調べものだけ';

async function call(method: string, path = '', body?: unknown) {
  const res = await app.handle(
    new Request(`http://localhost/assistant/preferences${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const confirm = (id: number | string, expectedContent: unknown = TEXT) =>
  call('POST', `/${id}/confirm`, { expectedContent });
const correct = (id: number | string, content: unknown = NEXT, expectedContent: unknown = TEXT) =>
  call('PATCH', `/${id}`, { expectedContent, content });
const remove = (id: number | string) => call('DELETE', `/${id}`);

type Listed = { id: number; content: string; status: string; sourceRefs: string[] };
const list = async () => (await call('GET')).body.preferences as Listed[];
const row = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const injected = async (marker = TEXT) => (await buildCompanionContext()).includes(marker);

async function pending(content = TEXT, sourceRefs = ['rapi_chat_message:1']): Promise<number> {
  const result = await createPreferenceCandidate({ content, sourceRefs });
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.id;
}

beforeEach(async () => {
  await db.knowledgeEntry.deleteMany();
});
afterAll(closeDb);

describe('GET /assistant/preferences', () => {
  test('is empty when nothing was learned', async () => {
    expect((await call('GET')).body).toEqual({ success: true, preferences: [] });
  });

  test('shows pending and confirmed rows with their sources, newest first', async () => {
    const first = await pending(TEXT, ['rapi_chat_message:1', 'task:2']);
    const second = await pending('二つめ: 休日は読むだけにする');
    await confirm(first);
    expect(await list()).toEqual([
      {
        id: second,
        content: '二つめ: 休日は読むだけにする',
        status: 'pending',
        sourceRefs: ['rapi_chat_message:1'],
      },
      {
        id: first,
        content: TEXT,
        status: 'confirmed',
        sourceRefs: ['rapi_chat_message:1', 'task:2'],
      },
    ]);
  });

  test('hides removed, archived and foreign rows', async () => {
    const removed = await pending();
    await remove(removed);
    const archived = await pending('古い好み: 紙に書いて整理する');
    await db.knowledgeEntry.update({
      where: { id: archived },
      data: { forgettingStage: 'archived' },
    });
    // `_` is a LIKE wildcard, so this prefix would slip through a plain SQL match.
    for (const sourceRef of [null, 'rapiXpref:task:1']) {
      await db.knowledgeEntry.create({
        data: {
          sourceType: 'user_learning',
          category: 'preference',
          title: 'x',
          content: 'x',
          contentHash: 'x',
          sourceRef,
        },
      });
    }
    expect(await list()).toEqual([]);
  });

  test('shows a conflicting or rewritten row as pending', async () => {
    const id = await pending();
    await confirm(id);
    await db.knowledgeEntry.update({ where: { id }, data: { content: NEXT } });
    expect(await list()).toMatchObject([{ id, status: 'pending' }]);
    await db.knowledgeEntry.update({ where: { id }, data: { validationStatus: 'conflict' } });
    expect(await list()).toMatchObject([{ id, status: 'pending' }]);
  });
});

describe('confirm and correct', () => {
  test('confirm puts the text into the prompt, and twice is harmless', async () => {
    const id = await pending();
    expect(await injected()).toBe(false);
    expect(await confirm(id)).toEqual({ status: 200, body: { success: true } });
    expect((await confirm(id)).status).toBe(200);
    expect(await injected()).toBe(true);
  });

  test('correct gives the prompt the new text only', async () => {
    const id = await pending();
    expect(await correct(id)).toEqual({ status: 200, body: { success: true } });
    expect(await injected(NEXT)).toBe(true);
    expect(await injected()).toBe(false);
    expect(await list()).toMatchObject([{ id, content: NEXT, status: 'confirmed' }]);
  });

  test('refuses with 409 when the text on screen is not the stored one', async () => {
    const id = await pending();
    const before = await row(id);
    const stale = { status: 409, body: { success: false, error: 'stale' } };
    expect(await confirm(id, '画面の古い文')).toEqual(stale);
    expect(await correct(id, NEXT, `${TEXT} `)).toEqual(stale);
    expect(await row(id)).toEqual(before);
    expect(await buildCompanionContext()).toBe('');
  });
});

describe('remove', () => {
  test.each([false, true])(
    'a removed row (confirmed: %p) leaves the list and the prompt',
    async (was) => {
      const id = await pending();
      if (was) await confirm(id);
      expect(await remove(id)).toEqual({ status: 200, body: { success: true } });
      expect((await remove(id)).status).toBe(200);
      expect(await list()).toEqual([]);
      expect(await injected()).toBe(false);
    },
  );

  test('confirm and correct are refused afterwards and do not bring it back', async () => {
    const id = await pending();
    await confirm(id);
    await remove(id);
    const gone = { status: 404, body: { success: false, error: 'not_found' } };
    expect(await confirm(id)).toEqual(gone);
    expect(await correct(id)).toEqual(gone);
    expect((await row(id)).validationStatus).toBe('rejected');
    expect(await list()).toEqual([]);
    expect(await buildCompanionContext()).toBe('');
  });

  test.each([
    ['confirm', (id: number, opts: object) => confirmPreference(id, opts)],
    ['correct', (id: number, opts: object) => correctPreference(id, NEXT, opts)],
  ])('a removal between the read and the write beats %s', async (_name, operate) => {
    const id = await pending();
    const result = await operate(id, {
      afterRead: async () => {
        await rejectPreference(id);
      },
    });
    expect(result).toEqual({ status: 'stale' });
    expect((await row(id)).validationStatus).toBe('rejected');
    expect(await buildCompanionContext()).toBe('');
  });
});

describe('refused requests', () => {
  test.each(['abc', '5e2', '0', '-1'])('id %p is a 400', async (id) => {
    expect((await confirm(id)).status).toBe(400);
    expect((await correct(id)).status).toBe(400);
    expect((await remove(id)).status).toBe(400);
  });

  test('an unknown or foreign id is a 404', async () => {
    const foreign = await db.knowledgeEntry.create({
      data: { sourceType: 'user_learning', title: 'o', content: TEXT, contentHash: 'o' },
    });
    for (const id of [999_999, foreign.id]) {
      expect((await confirm(id)).status).toBe(404);
      expect((await correct(id)).status).toBe(404);
      expect((await remove(id)).status).toBe(404);
    }
  });

  test('a missing or non-text body is a 400', async () => {
    const id = await pending();
    for (const body of [undefined, null, [], {}, { expectedContent: 1 }]) {
      expect((await call('POST', `/${id}/confirm`, body)).status).toBe(400);
      expect((await call('PATCH', `/${id}`, body)).status).toBe(400);
    }
    expect((await call('PATCH', `/${id}`, { expectedContent: TEXT })).status).toBe(400);
    expect((await row(id)).validationStatus).toBe('pending');
  });

  test.each(['', '   ', 'あ'.repeat(201), 'api_key=sk-aaaaaaaaaaaaaaaaaaaaaaaa'])(
    'new text %p is a 400 with a reason',
    async (content) => {
      const id = await pending();
      const res = await correct(id, content);
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, error: 'invalid' });
      expect(typeof res.body.reason).toBe('string');
      expect((await row(id)).content).toBe(TEXT);
    },
  );

  test('new text of exactly 200 characters is accepted', async () => {
    const id = await pending();
    expect((await correct(id, 'あ'.repeat(200))).status).toBe(200);
  });
});
