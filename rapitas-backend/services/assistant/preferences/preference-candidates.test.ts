/**
 * preference-candidates.test
 *
 * Fixes what may become a preference candidate: the user's own refusals,
 * edits and written reasons, each with a reference to the act; never a proxy's
 * answer, an unedited adoption, a menu line, or a citation of a message that was
 * not there. Also: nothing is stored twice, candidates are pending, and a model
 * that is off or fails means "skip and retry", never an external model.
 */
import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';

mock.module('../../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: async () => {},
}));

const { runPreferencePass } = await import('./preference-candidates');
const { createPreferenceCandidate } = await import('./preference-store');
const { createLocalModel, LocalModelUnavailableError } = await import('./preference-local-model');
const { runPreferencePassOnce } = await import('./preference-scheduler');
import type { LocalModel } from './preference-local-model';
import type { PreferenceSources, RawInputs, ScanRecord, ScanState } from './preference-sources';

const NOW = new Date('2026-12-06T00:00:00Z');

/** A stand-in knowledge table; `opts.db` makes the real duplicate check run on it. */
function fakeDb() {
  const rows: Record<string, unknown>[] = [];
  const knowledgeEntry = {
    findMany: async () => rows,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: rows.length + 1, ...data };
      rows.push(row);
      return row;
    },
  };
  const db = {
    knowledgeEntry,
    $transaction: async (fn: (tx: unknown) => unknown) => fn({ knowledgeEntry }),
  };
  return { rows, db };
}

/** Sources over fixed inputs that remember what earlier passes marked. */
function fakeSources(raw: Partial<RawInputs>, scanId: number | null = 1) {
  const marks: ScanRecord[] = [];
  const sources: PreferenceSources = {
    readState: async (): Promise<ScanState> => {
      const state: ScanState = { processed: new Set(), failures: new Map() };
      for (const m of marks) {
        m.processed.forEach((k) => state.processed.add(k));
        m.failed.forEach((k) => state.failures.set(k, (state.failures.get(k) ?? 0) + 1));
      }
      return state;
    },
    readRaw: async () => ({ messages: [], outcomes: [], answers: [], ...raw }),
    writeScan: async (record) => {
      if (scanId !== null) marks.push(record);
      return scanId;
    },
  };
  return { sources, marks };
}

function fakeModel(reply: (user: string) => string | Error, available = true) {
  const calls: string[] = [];
  const model: LocalModel = {
    isAvailable: () => available,
    complete: async (_system, user) => {
      calls.push(user);
      const out = reply(user);
      if (out instanceof Error) throw out;
      return out;
    },
  };
  return { model, calls };
}

const chat = [
  { id: 11, spaceId: 1, role: 'assistant', text: '明日の朝に実装を入れますか' },
  { id: 12, spaceId: 1, role: 'user', text: '朝は会議が多いので午後にして' },
];
const edited = {
  id: 30,
  proposalId: 29,
  outcome: 'adopted_edited',
  changed: ['title'],
  proposal: { title: '設定を直す' },
  sent: { title: '設定画面を直す' },
};
const asOutcome = { ...edited, id: 31, outcome: 'adopted_as_is', changed: [] };
const declined = { ...edited, id: 32, outcome: 'declined', changed: [] };
const answer = (answeredBy: string, answerText: string) =>
  ({
    answeredBy,
    answerText,
    answeredAt: '2026-12-05T00:00:00Z',
    answerTransitionIds: [501],
    questions: [{ options: [{ label: '案Aで進める' }], summary: '方針' }],
  }) as unknown as RawInputs['answers'][number];

const PREF = '{"preference":"午後に作業をまとめたい"}';
const conv = (ids: number[]) =>
  JSON.stringify({ candidates: [{ preference: '午後に実装したい', evidenceMessageIds: ids }] });

async function pass(
  raw: Partial<RawInputs>,
  reply: (u: string) => string | Error,
  available = true,
) {
  const { rows, db } = fakeDb();
  const { sources } = fakeSources(raw);
  const { model, calls } = fakeModel(reply, available);
  const store = (input: { content: string; sourceRefs: string[] }) =>
    createPreferenceCandidate(input, { db: db as never });
  const result = await runPreferencePass({ model, sources, store, now: NOW });
  return { result, rows, calls };
}

describe('what becomes a candidate', () => {
  const makes: [string, Partial<RawInputs>, string, string][] = [
    ['conversation refusal', { messages: chat }, conv([12]), 'rapi_chat_message:12'],
    ['conversation rephrase', { messages: chat }, conv([12]), 'rapi_chat_message:12'],
    ['edited draft', { outcomes: [edited] }, PREF, 'assistant_action:30,assistant_action:29'],
    ['declined draft', { outcomes: [declined] }, PREF, 'assistant_action:32,assistant_action:29'],
    [
      'own reason in a human answer',
      { answers: [answer('human', '## q: 方針\n自由入力: 午後にまとめて作業したいので')] },
      PREF,
      'workflow_transition:501',
    ],
  ];
  test.each(makes)(
    '%s -> one pending candidate with its reference',
    async (_n, raw, reply, ref) => {
      const out = await pass(raw, () => reply);
      expect(out.rows).toHaveLength(1);
      expect(out.rows[0]).toMatchObject({
        validationStatus: 'pending',
        category: 'preference',
        sourceType: 'user_learning',
        sourceRef: `rapi_pref:${ref}`,
      });
    },
  );

  const nothing: [string, Partial<RawInputs>][] = [
    ['proxy answer', { answers: [answer('proxy', '自由入力: 午後にまとめて作業したいので')] }],
    ['unknown author', { answers: [answer('unknown', '自由入力: 午後にまとめて作業したいので')] }],
    ['unedited adoption', { outcomes: [asOutcome] }],
    [
      'menu line only',
      { answers: [answer('human', '## q: 方針\n選択: 案Aで進める（影響: 速い）')] },
    ],
    ['option label only', { answers: [answer('human', '## q: 方針\n案Aで進める')] }],
    ['too short a reason', { answers: [answer('human', '自由入力: はい')] }],
    ['assistant words only', { messages: [chat[0]] }],
  ];
  test.each(nothing)('%s -> no candidate and no model call', async (_n, raw) => {
    const out = await pass(raw, () => PREF);
    expect(out.rows).toHaveLength(0);
    expect(out.calls).toHaveLength(0);
  });
});

describe('evidence of a conversation candidate', () => {
  test.each([
    ['an id that does not exist', [999]],
    ['the assistant message id', [11]],
    ['no evidence', []],
  ])('%s -> no candidate', async (_n, ids) => {
    const out = await pass({ messages: chat }, () => conv(ids));
    expect(out.rows).toHaveLength(0);
  });
});

describe('repeats', () => {
  test('the same material twice adds nothing and calls nothing the second time', async () => {
    const { rows, db } = fakeDb();
    const { sources } = fakeSources({ messages: chat });
    const { model, calls } = fakeModel(() => conv([12]));
    const store = (i: { content: string; sourceRefs: string[] }) =>
      createPreferenceCandidate(i, { db: db as never });
    await runPreferencePass({ model, sources, store, now: NOW });
    const second = await runPreferencePass({ model, sources, store, now: NOW });
    expect(rows).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(second.status).toBe('idle');
  });

  test('the same preference from a new material is a duplicate, not a second row', async () => {
    const out = await pass({ outcomes: [edited, { ...edited, id: 40 }] }, () => PREF);
    expect(out.rows).toHaveLength(1);
    expect(out.result).toMatchObject({ created: 1, duplicate: 1 });
  });
});

describe('local model off or failing', () => {
  test('disabled: nothing is read, marked or called, and the next pass works', async () => {
    const { rows, db } = fakeDb();
    const { sources, marks } = fakeSources({ messages: chat });
    const off = fakeModel(() => conv([12]), false);
    const store = (i: { content: string; sourceRefs: string[] }) =>
      createPreferenceCandidate(i, { db: db as never });
    const first = await runPreferencePass({ model: off.model, sources, store, now: NOW });
    expect(first.status).toBe('skipped_model_unavailable');
    expect(off.calls).toHaveLength(0);
    expect(marks).toHaveLength(0);
    const on = fakeModel(() => conv([12]));
    await runPreferencePass({ model: on.model, sources, store, now: NOW });
    expect(rows).toHaveLength(1);
  });

  test('throwing: no candidate, no mark, and the next pass works', async () => {
    const { rows, db } = fakeDb();
    const { sources, marks } = fakeSources({ messages: chat });
    const store = (i: { content: string; sourceRefs: string[] }) =>
      createPreferenceCandidate(i, { db: db as never });
    const bad = fakeModel(() => new LocalModelUnavailableError());
    const first = await runPreferencePass({ model: bad.model, sources, store, now: NOW });
    expect(first.status).toBe('aborted');
    expect(marks).toHaveLength(0);
    await runPreferencePass({ model: fakeModel(() => conv([12])).model, sources, store, now: NOW });
    expect(rows).toHaveLength(1);
  });

  test('the default model never calls out when disabled', async () => {
    let called = false;
    const model = createLocalModel({
      isEnabled: () => false,
      call: async () => ((called = true), ''),
    });
    expect(model.isAvailable()).toBe(false);
    await expect(model.complete('s', 'u')).rejects.toBeInstanceOf(LocalModelUnavailableError);
    expect(called).toBe(false);
  });

  test('the scan sources never import the shared client with its external fallback', () => {
    for (const file of [
      'preference-local-model.ts',
      'preference-candidates.ts',
      'preference-sources.ts',
    ]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/ai-client['"]|ai-client\/index|sendAIMessage/);
    }
  });
});

describe('marks', () => {
  test('unreadable output three times is given up on the third', async () => {
    const { sources, marks } = fakeSources({ outcomes: [edited] });
    const { model, calls } = fakeModel(() => 'not json');
    const store = async () => ({ status: 'invalid' as const, reason: 'x' });
    for (let i = 0; i < 4; i++) await runPreferencePass({ model, sources, store, now: NOW });
    expect(calls).toHaveLength(3);
    expect(marks[2].processed).toEqual(['assistant_action:30#adopted_edited']);
  });

  test('a mark that cannot be stored stores no candidate', async () => {
    const { rows, db } = fakeDb();
    const { sources } = fakeSources({ outcomes: [edited] }, null);
    const store = (i: { content: string; sourceRefs: string[] }) =>
      createPreferenceCandidate(i, { db: db as never });
    const out = await runPreferencePass({
      model: fakeModel(() => PREF).model,
      sources,
      store,
      now: NOW,
    });
    expect(out.status).toBe('scan_unrecorded');
    expect(rows).toHaveLength(0);
  });

  test('a preference the model finds none in is marked and stores nothing', async () => {
    const out = await pass({ outcomes: [edited] }, () => '{"preference":null}');
    expect(out.rows).toHaveLength(0);
    expect(out.result).toMatchObject({ status: 'done', processed: 1 });
  });
});

describe('scheduler', () => {
  test('two simultaneous runs share one pass', async () => {
    let runs = 0;
    const gate = Promise.withResolvers<void>();
    const run = async () => {
      runs++;
      await gate.promise;
      return { status: 'idle' as const };
    };
    const a = runPreferencePassOnce(run);
    const b = runPreferencePassOnce(run);
    expect(a).toBe(b);
    gate.resolve();
    await a;
    expect(runs).toBe(1);
  });

  test('a failing pass resolves to null so the schedule goes on', async () => {
    expect(
      await runPreferencePassOnce(async () => {
        throw new Error('x');
      }),
    ).toBeNull();
  });
});

describe('what is revisited and what is starved', () => {
  test('ensure throwing aborts without a mark and the default model retries later', async () => {
    let up = false;
    const model = createLocalModel({
      isEnabled: () => true,
      getUrl: async () => 'u',
      ensure: async () => {
        if (!up) throw new Error('not running');
        return { url: 'u', model: 'm' };
      },
      call: async () => conv([12]),
    });
    const { rows, db } = fakeDb();
    const { sources, marks } = fakeSources({ messages: chat });
    const store = (i: { content: string; sourceRefs: string[] }) =>
      createPreferenceCandidate(i, { db: db as never });
    expect((await runPreferencePass({ model, sources, store, now: NOW })).status).toBe('aborted');
    expect(marks).toHaveLength(0);
    up = true;
    await runPreferencePass({ model, sources, store, now: NOW });
    expect(rows).toHaveLength(1);
  });

  test('a long conversation is worked through over passes, oldest first', async () => {
    const long = Array.from({ length: 20 }, (_, i) => ({
      id: i + 1,
      spaceId: 1,
      role: 'user',
      text: `${i}`.padEnd(500, 'あ'),
    }));
    const { sources } = fakeSources({ messages: long });
    const { model, calls } = fakeModel(() => '{"candidates":[]}');
    const store = async () => ({ status: 'invalid' as const, reason: 'x' });
    for (let i = 0; i < 6; i++) await runPreferencePass({ model, sources, store, now: NOW });
    const seen = new Set(calls.flatMap((c) => [...c.matchAll(/\[(\d+)\]/g)].map((m) => m[1])));
    expect(seen.size).toBe(20);
    expect(calls[0]).toContain('[1]');
  });

  test('a decline later rewritten as an edited adoption is judged again', async () => {
    const { sources } = fakeSources({ outcomes: [declined] });
    const { model, calls } = fakeModel(() => PREF);
    const store = async () => ({ status: 'invalid' as const, reason: 'x' });
    await runPreferencePass({ model, sources, store, now: NOW });
    const rewritten = { ...declined, outcome: 'adopted_edited', changed: ['title'] };
    const again = fakeSources({ outcomes: [rewritten] });
    await runPreferencePass({
      model,
      sources: { ...again.sources, readState: sources.readState },
      store,
      now: NOW,
    });
    expect(calls).toHaveLength(2);
  });

  test('conversation does not take every slot of a pass', async () => {
    const spaces = Array.from({ length: 25 }, (_, i) => ({
      id: 100 + i,
      spaceId: i + 1,
      role: 'user',
      text: '午後にして',
    }));
    const { sources } = fakeSources({ messages: spaces, outcomes: [edited] });
    const { model, calls } = fakeModel(() => PREF);
    const store = async () => ({ status: 'invalid' as const, reason: 'x' });
    await runPreferencePass({ model, sources, store, now: NOW });
    expect(calls).toHaveLength(20);
    expect(calls.some((c) => c.includes('ラピの提案'))).toBe(true);
  });
});
