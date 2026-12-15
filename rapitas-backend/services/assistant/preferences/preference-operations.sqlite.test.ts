/**
 * preference-operations.sqlite.test
 *
 * The user's confirm / correct operations write only onto the text that was read
 * and only onto rows this feature owns. Real SQLite.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../../supervision/answer-records/answer-record.fixture';

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));

const {
  confirmPreference,
  correctPreference,
  createPreferenceCandidate,
  readConfirmedPreferences,
  rejectPreference,
} = await import('./preference-store');
const { confirmationMarker } = await import('./preference-guard');

const TEXT = '朝の時間にまとまった実装をしたい';
// Assembled at runtime so no secret-shaped literal sits in the repository.
const secret = `鍵は sk-${'a'.repeat(24)} を使いたい`;

/** Create a row that must be new and return its id. */
async function created(content = TEXT): Promise<number> {
  const result = await createPreferenceCandidate({
    content,
    sourceRefs: ['rapi_chat_message:12'],
  });
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.id;
}

const row = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const update = (id: number, data: Record<string, unknown>) =>
  db.knowledgeEntry.update({ where: { id }, data });

beforeEach(async () => {
  await db.knowledgeEntry.deleteMany();
});
afterAll(closeDb);

describe('the user operations', () => {
  test('confirm writes the marker of the current text, also when repeated', async () => {
    const id = await created();
    expect(await confirmPreference(id)).toEqual({ status: 'ok' });
    expect(await confirmPreference(id)).toEqual({ status: 'ok' });
    const stored = await row(id);
    expect(stored.validationStatus).toBe('validated');
    expect(stored.validationMethod).toBe(confirmationMarker(TEXT));
    expect(stored.validatedAt).not.toBeNull();
  });

  test('confirm writes nothing when the text changed after it was read', async () => {
    const id = await created();
    const result = await confirmPreference(id, {
      afterRead: async () => {
        await update(id, { content: '別の文' });
      },
    });
    expect(result).toEqual({ status: 'stale' });
    const stored = await row(id);
    expect(stored.validationStatus).toBe('pending');
    expect(stored.validationMethod).toBeNull();
  });

  test('correct writes nothing when the text changed after it was read', async () => {
    const id = await created();
    const result = await correctPreference(id, '直した文にしたい', {
      afterRead: async () => {
        await update(id, { content: '別の文' });
      },
    });
    expect(result).toEqual({ status: 'stale' });
    expect(await row(id)).toMatchObject({ content: '別の文', validationMethod: null });
  });

  test('correct stores the new text, bumps the version and confirms it', async () => {
    const id = await created();
    await correctPreference(id, '夜は調べものだけにしたい');
    const stored = await row(id);
    expect(stored.content).toBe('夜は調べものだけにしたい');
    expect(stored.title).toBe('夜は調べものだけにしたい');
    expect(stored.entryVersion).toBe(2);
    expect(stored.validationStatus).toBe('validated');
    expect(stored.validationMethod).toBe(confirmationMarker('夜は調べものだけにしたい'));
  });

  test('correct refuses an empty or secret text', async () => {
    const id = await created();
    expect((await correctPreference(id, ' ')).status).toBe('invalid');
    expect((await correctPreference(id, secret)).status).toBe('invalid');
    expect((await row(id)).content).toBe(TEXT);
  });

  test('rows this feature does not own, and missing rows, are not found', async () => {
    const other = await db.knowledgeEntry.create({
      data: {
        sourceType: 'user_learning',
        category: 'preference',
        title: 't',
        content: TEXT,
        contentHash: 'h',
      },
    });
    for (const id of [other.id, other.id + 999]) {
      expect(await confirmPreference(id)).toEqual({ status: 'not_found' });
      expect(await correctPreference(id, '直した')).toEqual({ status: 'not_found' });
      expect(await rejectPreference(id)).toEqual({ status: 'not_found' });
    }
    expect(await row(other.id)).toMatchObject({ validationStatus: 'pending', content: TEXT });
  });

  test('an archived row cannot be confirmed or corrected', async () => {
    const id = await created();
    await update(id, { forgettingStage: 'archived' });
    expect(await confirmPreference(id)).toEqual({ status: 'not_found' });
    expect(await correctPreference(id, '直した')).toEqual({ status: 'not_found' });
  });

  test('reads confirmed texts only, newest confirmation first, ties by id', async () => {
    expect(await readConfirmedPreferences()).toEqual([]);
    const ids = [
      await created('レビューは小さい単位で受けたい'),
      await created('夜は調べものだけにしたい'),
      await created('締め切りは前日に置きたい'),
    ];
    for (const id of ids) await confirmPreference(id);
    await update(ids[0], { validatedAt: new Date('2026-12-02T00:00:00Z') });
    await update(ids[1], { validatedAt: new Date('2026-12-01T00:00:00Z') });
    await update(ids[2], { validatedAt: new Date('2026-12-01T00:00:00Z') });
    await created('これは未確認のままにする');
    expect(await readConfirmedPreferences()).toEqual([
      'レビューは小さい単位で受けたい',
      '締め切りは前日に置きたい',
      '夜は調べものだけにしたい',
    ]);
  });
});
