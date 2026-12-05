/**
 * preference-injection.test
 *
 * Only a preference the user confirmed, whose text has not changed since, reaches
 * ラピ's prompt. Runs the real automatic validation and contradiction resolution
 * against real SQLite, so a path that writes 'validated' by itself is caught.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../../supervision/answer-records/answer-record.fixture';

let sent: { systemPrompt: string; content: string }[] = [];

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));
mock.module('../../memory/rag/search', () => ({
  vectorSearch: async () => [],
  searchKnowledge: async () => [],
}));
type Options = { systemPrompt: string; messages: { content: string }[] };
const record = (o: Options) =>
  sent.push({
    systemPrompt: o.systemPrompt,
    content: o.messages.map((m) => m.content).join('\n'),
  });
mock.module('../../../utils/ai-client', () => ({
  sendAIMessage: async (o: Options) => {
    record(o);
    return { content: '{}', tokensUsed: 0 };
  },
  sendAIMessageStream: async (o: Options) => {
    record(o);
    return new ReadableStream();
  },
}));

const { confirmPreference, correctPreference, createPreferenceCandidate, rejectPreference } =
  await import('./preference-store');
const { confirmationMarker } = await import('./preference-guard');
const {
  buildCompanionContext,
  formatCompanionContext,
  COMPANION_RESEARCH_RULES,
  MAX_COMPANION_CONTEXT_CHARS,
} = await import('../companion-context');
const { researchCandidates } = await import('../research');
const { revalidatePendingBacklog, validateEntry } = await import('../../memory/validation');
const { resolveContradiction } = await import('../../memory/contradiction-resolution');
const { createContentHash } = await import('../../memory/utils');

const TEXT = '好みマーカー: 朝に実装をまとめたい';
const HEADING = 'この人が確かめた好み';

async function pending(content = TEXT): Promise<number> {
  const result = await createPreferenceCandidate({
    content,
    sourceRefs: ['rapi_chat_message:1'],
  });
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.id;
}

async function confirmed(content = TEXT): Promise<number> {
  const id = await pending(content);
  await confirmPreference(id);
  return id;
}

const update = (id: number, data: Record<string, unknown>) =>
  db.knowledgeEntry.update({ where: { id }, data });
const row = (id: number) => db.knowledgeEntry.findUniqueOrThrow({ where: { id } });
const injected = async (marker = TEXT) => (await buildCompanionContext()).includes(marker);

async function contradictionWithOrdinary(preferenceId: number) {
  const ordinary = await db.knowledgeEntry.create({
    data: { sourceType: 'user_learning', title: 'o', content: 'o', contentHash: 'o' },
  });
  const contradiction = await db.knowledgeContradiction.create({
    data: { entryAId: preferenceId, entryBId: ordinary.id, contradictionType: 'preference' },
  });
  return { ordinaryId: ordinary.id, contradictionId: contradiction.id };
}

beforeEach(async () => {
  sent = [];
  await db.knowledgeContradiction.deleteMany();
  await db.knowledgeEntry.deleteMany();
  await db.timelineEvent.deleteMany();
  await db.userSettings.deleteMany();
  await db.project.deleteMany();
});
afterAll(closeDb);

describe('which preferences reach the prompt', () => {
  test('a pending candidate does not', async () => {
    await pending();
    expect(await buildCompanionContext()).toBe('');
  });

  test('a confirmed one does', async () => {
    await confirmed();
    expect(await buildCompanionContext()).toContain(`- ${TEXT}`);
  });

  test('a corrected one gives the new text only', async () => {
    const id = await pending();
    await correctPreference(id, '直した後: 夜は調べものだけ');
    expect(await injected('直した後')).toBe(true);
    expect(await injected()).toBe(false);
  });

  test('a removed one does not', async () => {
    const id = await confirmed();
    await rejectPreference(id);
    expect(await injected()).toBe(false);
  });

  test('the automatic pending sweep neither validates nor injects it', async () => {
    const id = await pending();
    const swept = await revalidatePendingBacklog();
    expect(swept.examined).toBe(0);
    expect(await row(id)).toMatchObject({ validationStatus: 'pending', validationMethod: null });
    expect(await injected()).toBe(false);
  });

  test('a queued validation does not overwrite the confirmation', async () => {
    const id = await confirmed();
    expect((await validateEntry(id)).status).toBe('skipped');
    expect((await row(id)).validationMethod).toBe(confirmationMarker(TEXT));
    expect(await injected()).toBe(true);
  });

  test.each(['merge', 'dismiss'] as const)(
    'contradiction resolution %s does not validate a pending one',
    async (resolution) => {
      const id = await pending();
      const { ordinaryId, contradictionId } = await contradictionWithOrdinary(id);
      await resolveContradiction(contradictionId, resolution);
      expect((await row(ordinaryId)).validationStatus).toBe('validated');
      expect((await row(id)).validationStatus).toBe('pending');
      expect(await injected()).toBe(false);
    },
  );

  test.each([
    ['keep_a', false],
    ['keep_b', true],
  ] as const)('contradiction resolution %s leaves the preference alone', async (res, swap) => {
    const id = await confirmed();
    const { ordinaryId, contradictionId } = await contradictionWithOrdinary(id);
    // Put the preference on the side the resolution discards.
    if (!swap) {
      await db.knowledgeContradiction.update({
        where: { id: contradictionId },
        data: { entryAId: ordinaryId, entryBId: id },
      });
    }
    await resolveContradiction(contradictionId, res);
    expect(await row(id)).toMatchObject({
      validationStatus: 'validated',
      forgettingStage: 'active',
    });
    expect(await injected()).toBe(true);
  });

  test("'validated' written by automatic processing is not enough", async () => {
    const id = await pending();
    await update(id, { validationStatus: 'validated', validationMethod: 'auto' });
    expect(await injected()).toBe(false);
  });

  test('a marker made for another text is not enough', async () => {
    const id = await pending();
    await update(id, {
      validationStatus: 'validated',
      validationMethod: confirmationMarker('別の文'),
    });
    expect(await injected()).toBe(false);
  });

  test('a text rewritten by the generic update drops out', async () => {
    const id = await confirmed();
    const content = '書き換え後: 汎用の更新';
    await update(id, { content, contentHash: createContentHash(content), entryVersion: 2 });
    expect(await injected('書き換え後')).toBe(false);
    expect(await injected()).toBe(false);
  });

  test('a rewritten title keeps it, since the title is never injected', async () => {
    const id = await confirmed();
    await update(id, { title: '題名マーカー' });
    expect(await injected()).toBe(true);
    expect(await injected('題名マーカー')).toBe(false);
  });

  test('an archived one does not', async () => {
    const id = await confirmed();
    await update(id, { forgettingStage: 'archived' });
    expect(await injected()).toBe(false);
  });

  test('a row without the prefix is left alone even with a marker', async () => {
    await db.knowledgeEntry.create({
      data: {
        sourceType: 'user_learning',
        category: 'preference',
        title: 't',
        content: TEXT,
        contentHash: createContentHash(TEXT),
        validationStatus: 'validated',
        validationMethod: confirmationMarker(TEXT),
      },
    });
    expect(await injected()).toBe(false);
  });

  test('a failed preference read leaves the rest of the context', async () => {
    await confirmed();
    await db.userSettings.create({ data: { rapiProfile: '紹介マーカー' } });
    const real = db.knowledgeEntry.findMany.bind(db.knowledgeEntry);
    const delegate = db.knowledgeEntry as unknown as { findMany: unknown };
    delegate.findMany = async () => {
      throw new Error('knowledge down');
    };
    try {
      const context = await buildCompanionContext();
      expect(context).toContain('紹介マーカー');
      expect(context).not.toContain(HEADING);
    } finally {
      delegate.findMany = real;
    }
  });
});

describe('budget', () => {
  const section = (context: string) =>
    context.split('\n\n').find((part) => part.startsWith(HEADING)) ?? '';

  test('keeps the newest confirmations within 300 characters, whole lines only', async () => {
    // Ten distinct 40-character texts: the near-duplicate check must not merge them.
    const texts = Array.from({ length: 10 }, (_, i) =>
      Array.from({ length: 40 }, (_, j) => String.fromCharCode(0x4e00 + i * 40 + j)).join(''),
    );
    for (const [i, text] of texts.entries()) {
      const id = await confirmed(text);
      await update(id, { validatedAt: new Date(Date.UTC(2026, 11, 1, 0, i)) });
    }
    const part = section(await buildCompanionContext());
    const lines = part.split('\n').slice(1);
    expect(part.length).toBeLessThanOrEqual(300);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines).toEqual(
      texts
        .slice()
        .reverse()
        .slice(0, lines.length)
        .map((t) => `- ${t}`),
    );
    expect(part).not.toContain(texts[0]);
  });

  const format = (patch: Partial<Parameters<typeof formatCompanionContext>[0]>) =>
    formatCompanionContext({ profile: null, character: null, goals: [], ...patch });
  const goals = Array.from({ length: 6 }, (_, i) => ({
    name: `目標${i}${'あ'.repeat(90)}`,
    themes: [],
    milestones: [{ name: 'い'.repeat(90), paused: false, dueDate: null, criteria: [] }],
  }));

  test('the 2000-character ceiling holds and the introduction shrinks', () => {
    const input = { profile: 'ぷ'.repeat(1200), character: 'き'.repeat(1200), goals };
    const without = format(input);
    const withPreference = format({ ...input, preferences: ['う'.repeat(90)] });
    expect(withPreference.length).toBeLessThanOrEqual(MAX_COMPANION_CONTEXT_CHARS);
    expect(withPreference).toContain(HEADING);
    const count = (text: string) => text.split('ぷ').length + text.split('き').length;
    expect(count(withPreference)).toBeLessThan(count(without));
  });

  test('one line is cut at 100 characters and newlines are flattened', () => {
    const lines = section(format({ preferences: [`見出し:\n${'う'.repeat(300)}`] })).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toHaveLength(100);
    expect(lines[1].startsWith('- 見出し: ')).toBe(true);
  });

  test('no preferences, blank ones, or no room: no heading', () => {
    expect(format({ preferences: [] })).toBe('');
    expect(format({ preferences: ['  '] })).toBe('');
    const full = Array.from({ length: 40 }, () => goals[0]);
    const context = format({ goals: full, preferences: ['う'.repeat(90)] });
    expect(context).not.toContain(HEADING);
    expect(context.length).toBeLessThanOrEqual(MAX_COMPANION_CONTEXT_CHARS);
  });
});

describe('research scene', () => {
  test('keeps the preference out of the instructions and forbids searching it', async () => {
    await confirmed();
    await researchCandidates({ goal: '教室を探す', axes: ['料金'] });
    expect(sent).toHaveLength(1);
    const { systemPrompt, content } = sent[0];
    expect(systemPrompt).not.toContain('好みマーカー');
    expect(systemPrompt).toContain(COMPANION_RESEARCH_RULES);
    expect(COMPANION_RESEARCH_RULES).toContain(
      '「この人が確かめた好み」の文も検索語と WebFetch の URL に入れない',
    );
    expect(content.indexOf('利用者の前提')).toBeGreaterThanOrEqual(0);
    expect(content.indexOf('好みマーカー')).toBeGreaterThan(content.indexOf('利用者の前提'));
  });
});
