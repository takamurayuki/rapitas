/**
 * preference-sources.sqlite.test
 *
 * The database side of the preference scan against real SQLite: the lookback
 * window, roles, the join of an outcome with its proposal and create request,
 * the scan marks that survive a restart, and a whole pass ending in a stored
 * pending candidate. A fake table would accept any `where` clause.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../../supervision/answer-records/answer-record.fixture';

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));

const { databaseSources } = await import('./preference-source-db');
const { runPreferencePass } = await import('./preference-candidates');
const { createLocalModel } = await import('./preference-local-model');

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const now = () => new Date();

async function space() {
  return (await db.rapiChatSpace.create({ data: {} })).id;
}
const message = (spaceId: number, role: string, text: string, createdAt: Date) =>
  db.rapiChatMessage.create({
    data: { spaceId, role, text, clientId: `${spaceId}-${text}-${createdAt.getTime()}`, createdAt },
  });
const action = (capabilityId: string, data: Record<string, unknown> = {}) =>
  db.assistantAction.create({
    data: { capabilityId, status: 'executed', ...data } as never,
    select: { id: true },
  });

beforeEach(async () => {
  await db.rapiChatMessage.deleteMany();
  await db.rapiChatSpace.deleteMany();
  await db.assistantAction.deleteMany();
  await db.knowledgeEntry.deleteMany();
});
afterAll(closeDb);

describe('readRaw', () => {
  test('reads user and assistant messages inside the lookback, oldest first', async () => {
    const s = await space();
    await message(s, 'user', '古い発言', ago(40));
    await message(s, 'system', 'システム', ago(1));
    const u = await message(s, 'user', '午後にしたい', ago(2));
    const a = await message(s, 'assistant', '分かりました', ago(1));
    const raw = await databaseSources.readRaw(now());
    expect(raw.messages.map((m) => m.id)).toEqual([u.id, a.id]);
    expect(raw.messages[0]).toMatchObject({ role: 'user', text: '午後にしたい', spaceId: s });
  });

  test('joins an outcome with its proposal and the create request', async () => {
    const proposal = await action('task.draft', {
      status: 'proposed',
      resultJson: JSON.stringify({ proposal: { title: '元' } }),
    });
    const created = await action('task.create', {
      argumentsJson: JSON.stringify({ title: '直した' }),
    });
    await action('proposal.outcome', {
      argumentsJson: JSON.stringify({ proposalId: proposal.id }),
      resultJson: JSON.stringify({
        kind: 'task',
        outcome: 'adopted_edited',
        changed: ['title'],
        createdActionId: created.id,
      }),
    });
    const raw = await databaseSources.readRaw(now());
    expect(raw.outcomes).toHaveLength(1);
    expect(raw.outcomes[0]).toMatchObject({
      proposalId: proposal.id,
      outcome: 'adopted_edited',
      changed: ['title'],
      proposal: { title: '元' },
      sent: { title: '直した' },
    });
  });

  test('a roadmap outcome carries the steps that were sent', async () => {
    const proposal = await action('roadmap.draft', {
      resultJson: JSON.stringify({ proposal: { steps: [{ title: '一歩', criteria: ['X'] }] } }),
    });
    const commit = await action('roadmap.commit', {
      argumentsJson: JSON.stringify({ sentSteps: [{ title: '一歩', criteria: [] }] }),
    });
    await action('proposal.outcome', {
      argumentsJson: JSON.stringify({ proposalId: proposal.id }),
      resultJson: JSON.stringify({
        kind: 'roadmap',
        outcome: 'adopted_edited',
        changed: ['step0.criteria'],
        createdActionId: commit.id,
      }),
    });
    const raw = await databaseSources.readRaw(now());
    expect(raw.outcomes[0].sent).toEqual([{ title: '一歩', criteria: [] }]);
  });

  test('an outcome row older than the lookback is not read', async () => {
    await action('proposal.outcome', {
      createdAt: ago(40),
      argumentsJson: JSON.stringify({ proposalId: 1 }),
      resultJson: JSON.stringify({ outcome: 'declined', kind: 'task', changed: [] }),
    });
    expect((await databaseSources.readRaw(now())).outcomes).toHaveLength(0);
  });

  test('nothing stored reads as empty, not as an error', async () => {
    const raw = await databaseSources.readRaw(now());
    expect(raw).toMatchObject({ messages: [], outcomes: [], answers: [] });
  });
});

describe('scan marks', () => {
  test('survive a restart: processed keys and failure counts are read back', async () => {
    await databaseSources.writeScan({ processed: ['a:1'], failed: ['b:2'] });
    await databaseSources.writeScan({ processed: [], failed: ['b:2'] });
    const state = await databaseSources.readState(now());
    expect([...state.processed]).toEqual(['a:1']);
    expect(state.failures.get('b:2')).toBe(2);
  });

  test('a mark older than the lookback plus a day is forgotten', async () => {
    await action('preference.scan', {
      createdAt: ago(40),
      resultJson: JSON.stringify({ processed: ['old:1'], failed: [] }),
    });
    expect((await databaseSources.readState(now())).processed.size).toBe(0);
  });

  test('other capabilities never count as marks', async () => {
    await action('task.draft', { resultJson: JSON.stringify({ processed: ['x:1'] }) });
    expect((await databaseSources.readState(now())).processed.size).toBe(0);
  });
});

describe('a whole pass on the real tables', () => {
  test('stores one pending candidate and a second pass adds nothing', async () => {
    const s = await space();
    const u = await message(s, 'user', '朝は会議が多いので午後にして', ago(1));
    const model = {
      isAvailable: () => true,
      complete: async () =>
        JSON.stringify({
          candidates: [{ preference: '午後に作業したい', evidenceMessageIds: [u.id] }],
        }),
    };
    const first = await runPreferencePass({ model, sources: databaseSources });
    const second = await runPreferencePass({ model, sources: databaseSources });
    expect(first).toMatchObject({ status: 'done', created: 1 });
    expect(second.status).toBe('idle');
    const rows = await db.knowledgeEntry.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      validationStatus: 'pending',
      category: 'preference',
      sourceType: 'user_learning',
      sourceRef: `rapi_pref:rapi_chat_message:${u.id}`,
    });
  });

  test('a local model whose startup fails leaves the message for the next pass', async () => {
    const s = await space();
    const u = await message(s, 'user', '朝は会議が多いので午後にして', ago(1));
    let up = false;
    const model = createLocalModel({
      isEnabled: () => true,
      getUrl: async () => 'http://localhost:0',
      ensure: async () => {
        if (!up) throw new Error('ollama is not running');
        return { url: 'http://localhost:0', model: 'm' };
      },
      call: async () =>
        JSON.stringify({
          candidates: [{ preference: '午後に作業したい', evidenceMessageIds: [u.id] }],
        }),
    });
    const first = await runPreferencePass({ model, sources: databaseSources });
    expect(first.status).toBe('aborted');
    expect(await db.assistantAction.count({ where: { capabilityId: 'preference.scan' } })).toBe(0);
    expect(await db.knowledgeEntry.count()).toBe(0);
    up = true;
    const next = await runPreferencePass({ model, sources: databaseSources });
    expect(next).toMatchObject({ status: 'done', created: 1 });
  });
});
