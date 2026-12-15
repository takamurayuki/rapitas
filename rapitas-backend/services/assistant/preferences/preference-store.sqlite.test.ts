/**
 * preference-store.sqlite.test
 *
 * The same preference is never stored twice, also after the user removed or
 * corrected it. Real SQLite: a fake
 * table would accept any `where` clause.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../../supervision/answer-records/answer-record.fixture';

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));

const { confirmPreference, correctPreference, createPreferenceCandidate, rejectPreference } =
  await import('./preference-store');
const { notLearnedPreference } = await import('./preference-guard');

const TEXT = '朝の時間にまとまった実装をしたい';
const REF = 'rapi_chat_message:12';
const tooMany = Array.from({ length: 11 }, (_, i) => `copilot_message:${i}`);
// Assembled at runtime so no secret-shaped literal sits in the repository.
const secret = `鍵は sk-${'a'.repeat(24)} を使いたい`;

const create = (content: string, sourceRefs: string[] = [REF]) =>
  createPreferenceCandidate({ content, sourceRefs });

/** Create a row that must be new and return its id. */
async function created(content = TEXT): Promise<number> {
  const result = await create(content);
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.id;
}

const row = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const count = () => db.knowledgeEntry.count();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(async () => {
  await db.knowledgeEntry.deleteMany();
});
afterAll(closeDb);

describe('createPreferenceCandidate does not store the same preference twice', () => {
  test('the same text twice', async () => {
    const id = await created();
    expect(await create(TEXT)).toEqual({ status: 'duplicate', id });
    expect(await count()).toBe(1);
  });

  test('only spacing and punctuation differ', async () => {
    const id = await created();
    expect(await create('朝の時間に、まとまった 実装をしたい。')).toEqual({
      status: 'duplicate',
      id,
    });
  });

  test('a near rewording', async () => {
    const id = await created();
    expect(await create('朝の時間にまとまった実装をしたいです')).toEqual({
      status: 'duplicate',
      id,
    });
  });

  test('after the user removed it', async () => {
    const id = await created();
    expect(await rejectPreference(id)).toEqual({ status: 'ok' });
    expect(await create(TEXT)).toEqual({ status: 'duplicate', id });
    const stored = await row(id);
    expect(stored.validationStatus).toBe('rejected');
    expect(stored.validationMethod).toBe('user_rejected');
    expect(await count()).toBe(1);
  });

  test('after the generic delete archived it', async () => {
    const id = await created();
    await db.knowledgeEntry.update({ where: { id }, data: { forgettingStage: 'archived' } });
    expect(await create(TEXT)).toEqual({ status: 'duplicate', id });
    expect(await count()).toBe(1);
  });

  test('the wording the user corrected away', async () => {
    const id = await created();
    expect(await correctPreference(id, '夜は調べものだけにしたい')).toEqual({ status: 'ok' });
    expect(await create(TEXT)).toEqual({ status: 'duplicate', id });
    expect(await count()).toBe(1);
  });

  test('a different preference is stored', async () => {
    await created();
    expect((await create('レビューは小さい単位で受けたい')).status).toBe('created');
    expect(await count()).toBe(2);
  });

  test('re-extraction leaves a confirmed row untouched', async () => {
    const id = await created();
    await confirmPreference(id);
    const before = await row(id);
    expect(await create(TEXT, ['copilot_message:9'])).toEqual({ status: 'duplicate', id });
    const after = await row(id);
    expect(after.validationMethod).toBe(before.validationMethod);
    expect(after.validatedAt).toEqual(before.validatedAt);
    expect(after.sourceRef).toBe(before.sourceRef);
  });

  test('two concurrent creations store one row', async () => {
    const firstRead = deferred();
    const release = deferred();
    let secondHasRead = false;
    const first = createPreferenceCandidate(
      { content: TEXT, sourceRefs: [REF] },
      {
        afterRead: async () => {
          firstRead.resolve();
          await release.promise;
        },
      },
    );
    await firstRead.promise;
    const second = createPreferenceCandidate(
      { content: TEXT, sourceRefs: [REF] },
      {
        afterRead: async () => {
          secondHasRead = true;
        },
      },
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(secondHasRead).toBe(false);
    release.resolve();
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.status)).toEqual(['created', 'duplicate']);
    expect(await count()).toBe(1);
  });

  test('a failed creation leaves nothing and does not block the next one', async () => {
    await expect(
      createPreferenceCandidate(
        { content: TEXT, sourceRefs: [REF] },
        {
          afterRead: async () => {
            throw new Error('read broke');
          },
        },
      ),
    ).rejects.toThrow('read broke');
    expect(await count()).toBe(0);
    expect((await create(TEXT)).status).toBe('created');
  });

  test('stores a pending, unconfirmed row pointing at the source actions', async () => {
    const result = await create(`  ${TEXT}  `, [REF, 'copilot_message:3']);
    if (result.status !== 'created') throw new Error('not created');
    const stored = await row(result.id);
    expect(stored).toMatchObject({
      sourceType: 'user_learning',
      category: 'preference',
      validationStatus: 'pending',
      validationMethod: null,
      content: TEXT,
      title: TEXT,
      sourceRef: `rapi_pref:${REF},copilot_message:3`,
    });
  });

  test.each([
    ['empty text', '   ', [REF]],
    ['punctuation only', '。、。', [REF]],
    ['201 characters', 'あ'.repeat(201), [REF]],
    ['no source', TEXT, []],
    ['11 sources', TEXT, tooMany],
    ['malformed source', TEXT, ['rapi_chat_message']],
    ['a source with a comma', TEXT, ['copilot_message:1,2']],
    ['a secret', secret, [REF]],
  ])('refuses %s', async (_name, content, sourceRefs) => {
    expect((await create(content, sourceRefs)).status).toBe('invalid');
    expect(await count()).toBe(0);
  });

  test('accepts 200 characters and 10 sources', async () => {
    const content = Array.from({ length: 200 }, (_, i) => String.fromCharCode(0x4e00 + i)).join('');
    expect((await create(content, tooMany.slice(0, 10))).status).toBe('created');
  });
});

describe('notLearnedPreference', () => {
  test('keeps rows without a sourceRef or with another prefix', async () => {
    const base = { sourceType: 'user_learning', content: 'c', contentHash: 'h' };
    await db.knowledgeEntry.create({ data: { ...base, title: 'null' } });
    await db.knowledgeEntry.create({ data: { ...base, title: 'file', sourceRef: 'src/a.ts:1' } });
    await created();
    const rows = await db.knowledgeEntry.findMany({
      where: { AND: [notLearnedPreference()] },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r) => r.title)).toEqual(['null', 'file']);
  });
});
