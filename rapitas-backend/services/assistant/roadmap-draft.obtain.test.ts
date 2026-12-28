/**
 * roadmap-draft.obtain.test
 *
 * The six scenes of task 2256 — things the user obtains rather than makes,
 * sittings per subject, and the schedule assumption — their edges, and the
 * wiring from the draft route.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import type { RoadmapDraft, RoadmapRound } from './roadmap-types';

const SCHEDULE_URL = 'https://www.ipa.go.jp/shiken/2026/ap_koudo_sc_kikan.html';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: { findFirst: async () => null },
    category: { findMany: async () => [] },
    theme: { findMany: async () => [] },
    project: { findMany: async () => [] },
  },
}));
let reply = '{}';
let extraction = '{}';
let draftPrompt = '';
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: { systemPrompt?: string }) => {
    const extracting = !!o.systemPrompt?.includes('抜き出');
    if (!extracting) draftPrompt = o.systemPrompt ?? '';
    return { content: extracting ? extraction : reply, tokensUsed: 0 };
  },
}));
mock.module('../system/rapi-profile-store', () => ({
  MAX_RAPI_PROFILE_LENGTH: 1200,
  readRapiProfile: async () => null,
  writeRapiProfile: async () => {},
  readRapiCharacter: async () => null,
  writeRapiCharacter: async () => {},
}));
mock.module('./action-log', () => ({
  recordAction: async () => null,
  listRecentActions: async () => [],
}));
let pageBody = '';
mock.module('../ai/page-reading/page-fetcher', () => ({
  MAX_PAGE_BYTES: 2 * 1024 * 1024,
  MAX_PAGE_CHARS: 12_000,
  PAGE_TIMEOUT_MS: 10_000,
  fetchPage: async (url: string) => ({
    url,
    finalUrl: url,
    status: 'ok',
    title: null,
    description: null,
    body: url === SCHEDULE_URL ? pageBody : '',
    truncated: false,
  }),
}));
mock.module('./research-materials', () => ({ researchStudyMaterials: async () => [] }));

const { draftRoadmap } = await import('./roadmap-draft');
const { capSteps } = await import('./roadmap-artifacts');
const { assistantRoadmapRoutes } = await import('../../routes/ai/assistant-roadmap.routes');

type Facts = Awaited<ReturnType<NonNullable<RoadmapRound['examLookup']>>>;

const TODAY = new Date('2026-12-23T03:00:00Z');
const APPLICATION = { start: '2027-01-27', end: '2027-02-16', sourceUrl: SCHEDULE_URL };
const EXAM = { start: '2027-02-06', end: '2027-03-15', sourceUrl: SCHEDULE_URL };
const SITTINGS = [
  { subject: '科目A', start: '2027-02-06', end: '2027-02-19', sourceUrl: SCHEDULE_URL },
  { subject: '科目B', start: '2027-03-03', end: '2027-03-15', sourceUrl: SCHEDULE_URL },
];
const APPLY_QUOTE = '2027年1月27日（水曜日）～2027年2月16日（火曜日）';
const QUOTE_A = '2027年2月6日（土曜日）～2027年2月19日（金曜日）';
const QUOTE_B = '2027年3月3日（水曜日）～2027年3月15日（月曜日）';
const PAST_QUOTE = '過去問題は本ページで公開しています。';

const step = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  action: `${title}を実行する`,
  done: ['1件終える', '結果を記録する', '見直しを1回する'],
  ...extra,
});
const past = { uses: ['過去問'], obtain: ['過去問'] };
const subjectSteps = [
  step('科目Aの過去問を解く', { ...past, subject: '科目A', dueInDays: 92 }),
  step('科目Bの過去問を解く', { ...past, subject: '科目B', dueInDays: 92 }),
];
const model = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    goal: '応用情報技術者試験に合格する',
    themeChoice: { kind: 'none' },
    projectChoice: { kind: 'none' },
    examName: '応用情報技術者試験 令和8年度後期',
    // 2026-12-23 + 98 days = 2027-03-31.
    deadlineInDays: 98,
    assumptions: ['平日は1時間使える'],
    steps: subjectSteps,
    ...extra,
  });
const officialPages = () => {
  pageBody = [APPLY_QUOTE, QUOTE_A, QUOTE_B, PAST_QUOTE].join('\n');
  extraction = JSON.stringify({
    application: { page: 1, quote: APPLY_QUOTE },
    exam: [
      { page: 1, quote: QUOTE_A, subject: '科目A' },
      { page: 1, quote: QUOTE_B, subject: '科目B' },
    ],
    materials: [{ name: '過去問', page: 1, quote: PAST_QUOTE }],
  });
};

const draftOn = async (today: Date = TODAY, examLookup?: RoadmapRound['examLookup']) =>
  (await draftRoadmap(
    '応用情報に合格したい',
    { themes: [], projects: [] },
    { today, ...(examLookup ? { examLookup } : {}) },
  )) as RoadmapDraft;
const draftWith = (facts: Facts, today: Date = TODAY) => draftOn(today, async () => facts);

const titles = (draft: RoadmapDraft) => draft.steps.map((s) => s.title);
const named = (draft: RoadmapDraft, title: string) => draft.steps.find((s) => s.title === title)!;
const notes = (draft: RoadmapDraft) => draft.assumptions.join('\n');
const count = (list: string[], title: string) => list.filter((t) => t === title).length;

beforeEach(() => {
  reply = model();
  extraction = '{}';
  pageBody = '';
});

describe('task 2256 scenes', () => {
  test('場面1: 入手する物は「入手する」手順が1件入り、「作る」は無い', async () => {
    officialPages();
    expect(JSON.parse(reply).steps.every((s: object) => 'obtain' in s)).toBe(true);

    const draft = await draftOn();

    expect(count(titles(draft), '過去問を入手する')).toBe(1);
    expect(titles(draft)).not.toContain('過去問を作る');
    expect(titles(draft).indexOf('過去問を入手する')).toBeLessThan(
      titles(draft).indexOf('科目Aの過去問を解く'),
    );
    expect(named(draft, '過去問を入手する').description).toContain(PAST_QUOTE);
    expect(named(draft, '過去問を入手する').description).toContain(SCHEDULE_URL);
    expect(draft.steps.some((s) => 'obtain' in s || 'subject' in s)).toBe(false);
  });

  test('場面2: 作る物は作る手順が入る', async () => {
    reply = model({
      examName: null,
      steps: [step('間違いノートを見直す', { uses: ['間違いノート'] })],
    });

    const draft = await draftWith({});

    expect(titles(draft)).toEqual(['間違いノートを作る', '間違いノートを見直す']);
  });

  test('場面3: 科目ごとの最終日で期限を抑える', async () => {
    officialPages();
    const sent = JSON.parse(reply).steps;
    expect(sent.every((s: object) => 'obtain' in s && 'subject' in s)).toBe(true);

    const draft = await draftOn();

    expect(named(draft, '科目Aの過去問を解く').dueDate).toBe('2027-02-19');
    expect(named(draft, '科目Bの過去問を解く').dueDate).toBe('2027-03-15');
    expect(notes(draft)).toContain('科目Aの実施期間 2027-02-06～2027-02-19');
    expect(notes(draft)).toContain('科目Aの実施期間の最終日（2027-02-19）を超える期限');
  });

  test('場面4: 実施期間が1つなら、その最終日以前', async () => {
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(named(draft, '科目Aの過去問を解く').dueDate).toBe('2027-03-15');
    expect(named(draft, '科目Bの過去問を解く').dueDate).toBe('2027-03-15');
  });

  const assumed = {
    assumptions: ['平日は1時間使える', '申込期間と日程は公式サイトで確認する'],
    scheduleAssumptions: [1],
  };

  test('場面5: 日程が見つかれば、日程確認の前提を外す', async () => {
    reply = model(assumed);
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(notes(draft)).not.toContain('公式サイトで確認する');
    expect(draft.assumptions).toContain('平日は1時間使える');
  });

  test('場面6: 見つからなければ前提を残し、確かめられなかったと書く', async () => {
    reply = model(assumed);
    const draft = await draftWith({});

    expect(draft.assumptions).toContain('申込期間と日程は公式サイトで確認する');
    expect(notes(draft)).toContain('公式の日程を確かめられなかった');
  });

  test.each<[unknown]>([[undefined], [1], [['1']], [[9, -1]]])(
    '番号が不正なら前提を残す (%p)',
    async (scheduleAssumptions) => {
      reply = model({ ...assumed, scheduleAssumptions });
      const draft = await draftWith({ application: APPLICATION, exam: EXAM });

      expect(draft.assumptions).toContain('申込期間と日程は公式サイトで確認する');
    },
  );

  test.each<[string, Facts]>([
    ['申込期間だけ', { application: APPLICATION }],
    ['実施期間だけ', { exam: EXAM }],
  ])('片方だけなら前提を残す: %s', async (_case, facts) => {
    reply = model(assumed);
    const draft = await draftWith(facts);

    expect(draft.assumptions).toContain('申込期間と日程は公式サイトで確認する');
  });
});

describe('subjects', () => {
  const facts: Facts = { application: APPLICATION, exam: EXAM, sittings: SITTINGS };

  test.each([
    [58, '2027-02-19'],
    [59, '2027-02-19'],
  ])('科目の最終日の境界: %p 日後は %s', async (dueInDays, due) => {
    // 2026-12-23 + 70 days = 2027-03-03, inside the overall last day.
    reply = model({
      deadlineInDays: 70,
      steps: [step('演習', { subject: '科目A', dueInDays })],
    });
    const draft = await draftWith(facts);

    expect(named(draft, '演習').dueDate).toBe(due);
    expect(notes(draft).includes('科目Aの実施期間の最終日（')).toBe(dueInDays === 59);
    expect(notes(draft)).not.toContain('試験の実施期間の最終日（');
  });

  test.each(['科目A群', '科目ａ', '科目 A 試験'])(
    '表記ゆれを同じ科目にする: %s',
    async (subject) => {
      reply = model({ steps: [step('演習', { subject, dueInDays: 92 })] });

      expect(named(await draftWith(facts), '演習').dueDate).toBe('2027-02-19');
    },
  );

  test.each([[null], ['科目C']])(
    '科目が無い・一致しない手順は全体の最終日 (%p)',
    async (subject) => {
      reply = model({ steps: [step('演習', { subject, dueInDays: 92 })] });

      expect(named(await draftWith(facts), '演習').dueDate).toBe('2027-03-15');
    },
  );

  test('終了した科目は期限を外す', async () => {
    const draft = await draftWith(
      { exam: EXAM, sittings: SITTINGS },
      new Date('2027-02-20T03:00:00Z'),
    );

    expect(named(draft, '科目Aの過去問を解く').dueDate).toBeUndefined();
    expect(named(draft, '科目Bの過去問を解く').dueDate).toBe('2027-03-15');
    expect(notes(draft)).toContain('科目Aの実施期間（～2027-02-19）は終了している');
  });
});

describe('obtained things', () => {
  test('入手の手順は1件だけ', async () => {
    const draft = await draftWith({});

    expect(count(titles(draft), '過去問を入手する')).toBe(1);
    expect(titles(draft)[1]).toBe('過去問を入手する');
  });

  test('uses に無く obtain にだけある名前も入手する', async () => {
    reply = model({ examName: null, steps: [step('読む', { obtain: ['参考書'] })] });

    expect(titles(await draftWith({}))).toEqual(['参考書を入手する', '読む']);
  });

  test('既存の入手手順を前に移す', async () => {
    reply = model({
      examName: null,
      steps: [step('解く', past), step('過去問を取り寄せる', { produces: ['過去問'] })],
    });

    expect(titles(await draftWith({}))).toEqual(['過去問を取り寄せる', '解く']);
  });

  test.each<[string, Facts]>([
    ['両期間が判明', { application: APPLICATION, exam: EXAM }],
    ['公式ページを取得できない', {}],
  ])('申込手順の入手物を引き継ぐ: %s', async (_case, facts) => {
    reply = model({
      steps: [
        step('受験を申し込む', { exam: 'application', ...past }),
        step('解く', { uses: ['過去問'] }),
      ],
    });
    const draft = await draftWith(facts);

    expect(titles(draft)).toContain('過去問を入手する');
    expect(titles(draft)).not.toContain('過去問を作る');
  });

  test('まとめ手順の完了条件', () => {
    const plain = { title: '手順', description: '', acceptanceCriteria: [] };
    const steps = [plain, plain, { ...plain, examRole: 'application' as const }];
    const { steps: kept } = capSteps(steps, 2, { today: TODAY });

    expect(kept[0].acceptanceCriteria).toContain('作る物と入手する物がすべて保存されている');
  });

  test('調査には入手する物の名前だけを渡す', async () => {
    const asked: string[][] = [];
    await draftOn(TODAY, async (_name, obtain) => {
      asked.push(obtain);
      return {};
    });

    expect(asked).toEqual([['過去問']]);
  });
});

const post = async (text: string) => {
  const res = await assistantRoadmapRoutes.handle(
    new Request('http://localhost/assistant/roadmap/draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    }),
  );
  return ((await res.json()) as { draft: RoadmapDraft }).draft;
};

describe('wiring from the draft route', () => {
  // Far future: the route cannot be given a fixed today.
  const future = (text: string) => text.replaceAll('2027年', '2099年');
  const futurePages = () => {
    officialPages();
    pageBody = future(pageBody);
    extraction = future(extraction);
  };

  test.each(['"obtain": string[]', '"subject": string | null', '"scheduleAssumptions": number[]'])(
    '配線: 指示で %s を求める',
    async (instruction) => {
      await post('応用情報に合格したい');
      expect(draftPrompt).toContain(instruction);

      await draftRoadmap(
        'x',
        { themes: [], projects: [] },
        { answers: [{ question: 'q', answer: 'a' }], examLookup: async () => ({}) },
      );
      expect(draftPrompt).toContain(instruction);
    },
  );

  // route -> draftRoadmap -> orderByArtifacts, with the materials of the real lookup.
  test('配線: ルートから入手の手順と出典が出る', async () => {
    futurePages();
    const draft = await post('応用情報に合格したい');

    expect(named(draft, '過去問を入手する').description).toContain(SCHEDULE_URL);
    expect(titles(draft)).not.toContain('過去問を作る');
  });

  test('配線: ルートから科目ごとの期限になる', async () => {
    // The route dates from the real today, so only a far-future sitting caps.
    reply = model({
      deadlineInDays: 3650,
      steps: subjectSteps.map((s) => ({ ...s, dueInDays: 3650 })),
    });
    officialPages();
    const near = (text: string) => text.replaceAll('2027年', '2030年');
    pageBody = near(pageBody);
    extraction = near(extraction);

    const draft = await post('応用情報に合格したい');

    expect(named(draft, '科目Aの過去問を解く').dueDate).toBe('2030-02-19');
    expect(named(draft, '科目Bの過去問を解く').dueDate).toBe('2030-03-15');
  });

  // route -> draftRoadmap -> withoutScheduleChecks, once both periods are read.
  test('配線: ルートから日程確認の前提が消える', async () => {
    reply = model({
      assumptions: ['申込期間と日程は公式サイトで確認する'],
      scheduleAssumptions: [0],
    });
    futurePages();

    const draft = await post('応用情報に合格したい');

    expect(notes(draft)).not.toContain('公式サイトで確認する');
  });
});
