/**
 * roadmap-draft.exam.test
 *
 * A certification goal is dated from the official schedule: the five scenes of
 * task 2249, their edges, and the wiring from the draft route.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import type { RoadmapDraft, RoadmapRound } from './roadmap-types';

const SCHEDULE_URL = 'https://www.ipa.go.jp/shiken/2026/ap_koudo_sc_kikan.html';
const REFORM_URL = 'https://www.ipa.go.jp/shiken/syllabus/henkou/2026/20261222.html';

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
const { assistantRoadmapRoutes } = await import('../../routes/ai/assistant-roadmap.routes');

type Facts = Awaited<ReturnType<NonNullable<RoadmapRound['examLookup']>>>;

const APPLICATION = { start: '2027-01-27', end: '2027-02-16', sourceUrl: SCHEDULE_URL };
const EXAM = { start: '2027-02-06', end: '2027-03-15', sourceUrl: SCHEDULE_URL };
const TODAY = new Date('2026-12-23T03:00:00Z');

const step = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  action: `${title}を実行する`,
  done: ['1件終える', '結果を記録する', '見直しを1回する'],
  ...extra,
});
const model = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    goal: '応用情報技術者試験に合格する',
    themeChoice: { kind: 'none' },
    projectChoice: { kind: 'none' },
    examName: '応用情報技術者試験 令和8年度後期',
    // 2026-12-23 + 98 days = 2027-03-31.
    deadlineInDays: 98,
    assumptions: ['平日は1時間使える'],
    steps: [
      step('テキストを読む', { dueInDays: 30 }),
      step('受験を申し込む', { dueInDays: 40, exam: 'application' }),
      step('科目Bの演習をする', { dueInDays: 84 }),
      step('模擬試験を解く', { dueInDays: 92 }),
    ],
    ...extra,
  });

let lookups: string[] = [];
const draftWith = async (facts: Facts, today: Date = TODAY) =>
  (await draftRoadmap(
    '応用情報に合格したい',
    { themes: [], projects: [] },
    {
      today,
      examLookup: async (name) => {
        lookups.push(name);
        return facts;
      },
    },
  )) as RoadmapDraft;

const dues = (draft: RoadmapDraft) => draft.steps.map((s) => s.dueDate).filter(Boolean);
const applying = (draft: RoadmapDraft) => draft.steps.filter((s) => s.title.includes('申し込'));
const checking = (draft: RoadmapDraft) => draft.steps.filter((s) => s.title.includes('確認する'));
const notes = (draft: RoadmapDraft) => draft.assumptions.join('\n');

beforeEach(() => {
  reply = model();
  extraction = '{}';
  pageBody = '';
  lookups = [];
});

describe('official schedule scenes', () => {
  test('場面1: 超えた期限は最終日になる', async () => {
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(lookups).toEqual(['応用情報技術者試験 令和8年度後期']);
    expect(applying(draft)).toHaveLength(1);
    expect(applying(draft)[0].dueDate).toBe('2027-01-27');
    expect(applying(draft)[0].description).toContain(SCHEDULE_URL);
    expect(dues(draft).every((d) => d! <= '2027-03-15')).toBe(true);
    expect(draft.deadline).toBe('2027-03-15');
    expect(notes(draft)).toContain(SCHEDULE_URL);
    expect(notes(draft)).toContain('最終日に直した');
    expect(draft.assumptions).toContain('平日は1時間使える');
    expect(draft.steps.some((s) => 'examRole' in s || 'uses' in s || 'produces' in s)).toBe(false);
  });

  test('場面2: 実施期間だけなら期限を抑え、申込期間は未確認と書く', async () => {
    const draft = await draftWith({ exam: EXAM });

    expect(dues(draft).every((d) => d! <= '2027-03-15')).toBe(true);
    expect(draft.deadline).toBe('2027-03-15');
    expect(notes(draft)).toContain('申込期間は公式のページで確かめられなかった');
    expect(applying(draft)).toHaveLength(0);
    expect(checking(draft)).toHaveLength(1);
    expect(checking(draft)[0].dueDate).toBeUndefined();
  });

  test('場面3: 何も見つからなければ日付を作らない', async () => {
    const draft = await draftWith({});

    expect(dues(draft)).toEqual([]);
    expect(draft.deadline).toBeUndefined();
    expect(notes(draft)).toContain('公式の日程を確かめられなかった');
    expect(checking(draft)[0].description).toContain('公式の日程を確かめられなかった');
  });

  test('場面3: 調査が例外を投げても下書きは返る', async () => {
    const draft = (await draftRoadmap(
      'x',
      { themes: [], projects: [] },
      {
        today: TODAY,
        examLookup: async () => {
          throw new Error('offline');
        },
      },
    )) as RoadmapDraft;

    expect(dues(draft)).toEqual([]);
    expect(notes(draft)).toContain('公式の日程を確かめられなかった');
  });

  test('場面4: 最後の回は前提と手順に出典付きで書く', async () => {
    const quote = '2027年4月以降は新たな試験制度に基づいて試験を実施します。';
    const draft = await draftWith({
      application: APPLICATION,
      exam: EXAM,
      finalRound: { quote, sourceUrl: REFORM_URL },
    });

    expect(notes(draft)).toContain(quote);
    expect(notes(draft)).toContain(REFORM_URL);
    expect(applying(draft)[0].description).toContain(quote);
    expect(applying(draft)[0].description).toContain(REFORM_URL);
  });

  test.each([[null], [''], [undefined]])(
    '場面5: 資格でないゴールは調べない (%p)',
    async (examName) => {
      reply = model({ goal: '引っ越す', examName });
      const draft = await draftWith({ exam: EXAM });

      expect(lookups).toEqual([]);
      expect(draft.deadline).toBe('2027-03-31');
      expect(draft.steps).toHaveLength(4);
      expect(draft.assumptions).toEqual(['平日は1時間使える']);
    },
  );

  test.each<[string, Facts, Date]>([
    ['両方の期間が判明', { application: APPLICATION, exam: EXAM }, TODAY],
    ['期間が不明', {}, TODAY],
    ['期間が終了', { exam: EXAM }, new Date('2027-04-01T03:00:00Z')],
  ])('最後の回を確かめられなければ前提と手順に書く: %s', async (_case, facts, today) => {
    const draft = await draftWith(facts, today);
    const line = '最後の回か）は公式のページで確かめられなかった';

    expect(notes(draft)).toContain(line);
    expect(draft.steps[0].description).toContain(line);
  });

  test('申込手順に予約の決まりと出典を書き、全科目の予約を完了条件にする', async () => {
    const quote = '科目A群と科目B群を同時に予約していただきます。';
    const draft = await draftWith({
      application: APPLICATION,
      exam: EXAM,
      booking: { quote, sourceUrl: SCHEDULE_URL },
    });

    expect(applying(draft)[0].description).toContain(quote);
    expect(applying(draft)[0].acceptanceCriteria).toContain('全ての科目の試験日時と会場を予約した');
    expect(notes(draft)).toContain(quote);
  });

  test('次の回が無くても満たせる完了条件にする', async () => {
    const draft = await draftWith({ exam: EXAM }, new Date('2027-04-01T03:00:00Z'));
    const criteria = checking(draft)[0].acceptanceCriteria;

    expect(criteria).not.toContain('次の回の申込期間を書き留めた');
    expect(criteria.some((c) => c.includes('無い場合'))).toBe(true);
  });

  test('質問だけの回は調べない', async () => {
    reply = model({ steps: [], questions: [{ question: 'q', options: ['a', 'b'] }] });
    const draft = await draftWith({ exam: EXAM });

    expect(lookups).toEqual([]);
    expect(draft.steps).toEqual([]);
  });

  test('最終日の翌日ちょうどは最終日に直す', async () => {
    // 2026-12-23 + 83 days = 2027-03-16.
    reply = model({ deadlineInDays: 83, steps: [step('演習', { dueInDays: 83 })] });
    const draft = await draftWith({ exam: EXAM });

    expect(draft.steps.at(-1)!.dueDate).toBe('2027-03-15');
    expect(draft.deadline).toBe('2027-03-15');
    expect(notes(draft)).toContain('最終日に直した');
  });

  test('最終日ちょうどと今日開始は残る', async () => {
    // 2027-01-27 + 47 days = 2027-03-15.
    reply = model({ deadlineInDays: 47, steps: [step('演習', { dueInDays: 47 })] });
    const draft = await draftWith(
      { application: APPLICATION, exam: EXAM },
      new Date('2027-01-27T03:00:00Z'),
    );

    expect(applying(draft)[0].dueDate).toBe('2027-01-27');
    expect(draft.steps.at(-1)!.dueDate).toBe('2027-03-15');
    expect(draft.deadline).toBe('2027-03-15');
    expect(notes(draft)).not.toContain('最終日に直した');
  });

  test('上限を超えても申込手順は残る', async () => {
    reply = model({ steps: Array.from({ length: 12 }, (_, i) => step(`手順${i + 1}`)) });
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(draft.steps).toHaveLength(12);
    expect(applying(draft)).toHaveLength(1);
    expect(draft.steps.some((s) => s.title === '手順12')).toBe(false);
    expect(notes(draft)).toContain('12件');
  });

  test('日本時間の日付で比べる', async () => {
    // 2027-02-17 07:00 in Japan: the application window closed yesterday.
    const draft = await draftWith(
      { application: APPLICATION, exam: EXAM },
      new Date('2027-02-16T22:00:00Z'),
    );

    expect(dues(draft)).toEqual([]);
    expect(notes(draft)).toContain('終了');
  });

  test('終了した回には期限を付けない', async () => {
    const draft = await draftWith(
      { application: APPLICATION, exam: EXAM },
      new Date('2027-04-01T03:00:00Z'),
    );

    expect(dues(draft)).toEqual([]);
    expect(draft.deadline).toBeUndefined();
    expect(applying(draft)).toHaveLength(0);
    expect(checking(draft)[0].title).toContain('次の回');
    expect(notes(draft)).toContain('終了');
  });

  test('申込期間だけなら他の期限を外す', async () => {
    const draft = await draftWith({ application: APPLICATION });

    expect(dues(draft)).toEqual(['2027-01-27']);
    expect(draft.deadline).toBeUndefined();
    expect(notes(draft)).toContain('試験の実施期間は公式のページで確かめられなかった');
  });

  test('節目の期限も最終日で抑え、追加手順は最初の節目に付ける', async () => {
    reply = model({
      projectChoice: { kind: 'new', name: '合格', reason: 'r' },
      milestones: [{ name: '基礎', done: ['1章'], dueInDays: 98 }],
    });
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(draft.milestones[0].dueDate).toBe('2027-03-15');
    expect(applying(draft)[0].milestoneIndex).toBe(0);
  });
});

describe('artifacts of a replaced application step', () => {
  const made = (artifact: string) =>
    model({
      steps: [
        step('受験を申し込む', { exam: 'application', produces: [artifact] }),
        step(`${artifact}を使う`, { uses: [artifact], dueInDays: 92 }),
      ],
    });

  test.each<[string, string, Facts, Date]>([
    ['申込期間は不明', '予約確認票', { exam: EXAM }, TODAY],
    ['公式ページを取得できない', '申込番号の控え', {}, TODAY],
    [
      '申込期間は終了済み',
      '受験会場メモ',
      { application: APPLICATION, exam: EXAM },
      new Date('2027-04-01T03:00:00Z'),
    ],
    ['実施期間しか判明しない', '支払証明書', { exam: EXAM }, TODAY],
  ])('%s: 作る手順が使う手順の前に残る', async (_case, artifact, facts, today) => {
    reply = made(artifact);
    const draft = await draftWith(facts, today);
    const titles = draft.steps.map((s) => s.title);
    const maker = titles.indexOf(`${artifact}を作る`);

    expect(maker).toBeGreaterThanOrEqual(0);
    expect(maker).toBeLessThan(titles.indexOf(`${artifact}を使う`));
    expect(applying(draft)).toHaveLength(0);
    expect(dues(draft).every((d) => d! <= '2027-03-15')).toBe(true);
  });

  test('申込手順を置き換えるときは、成果物を引き継ぐ', async () => {
    reply = made('予約確認票');
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(draft.steps.map((s) => s.title)).toEqual([
      '受験を申し込み、試験の日時と会場を予約する',
      '予約確認票を使う',
    ]);
    expect(draft.steps[0].description).toContain('予約確認票');
  });

  test('申込手順が使う物を作る手順は、申込手順の前に並ぶ', async () => {
    reply = model({
      steps: [
        step('受験を申し込む', { exam: 'application', uses: ['顔写真'] }),
        step('写真を撮る', { produces: ['顔写真'], dueInDays: 80 }),
      ],
    });
    const draft = await draftWith({ application: APPLICATION, exam: EXAM });

    expect(draft.steps.map((s) => s.title)).toEqual([
      '写真を撮る',
      '受験を申し込み、試験の日時と会場を予約する',
    ]);
    expect(draft.steps[0].dueDate).toBe('2027-01-27');
  });
});

describe('where to check the schedule', () => {
  const IPA_PAGE = '公式ページ（https://www.ipa.go.jp/shiken/）で';
  const BODY_PAGE = '試験の実施団体の公式ページ';
  const ENDED = { exam: { ...EXAM, sourceUrl: 'https://example.com/exam' } };
  const AFTER_EXAM = new Date('2027-04-01T03:00:00Z');
  const firstStep = async (examName: string, facts: Facts = {}, today?: Date) => {
    reply = model({ examName });
    return (await draftWith(facts, today)).steps[0].description;
  };

  test.each([
    '日商簿記検定2級',
    '情報セキュリティマネジメントシステム審査員',
    'Salesforce認定システムアーキテクト',
    '応用情報',
  ])('IPA以外の資格はIPAの案内をしない: %s', async (examName) => {
    const description = await firstStep(examName);

    expect(description).toContain(BODY_PAGE);
    expect(description).not.toContain('ipa.go.jp');
  });

  test('IPA以外の資格は次の回の確認でもIPAを案内しない', async () => {
    const description = await firstStep('日商簿記検定2級', ENDED, AFTER_EXAM);

    expect(description).toContain(BODY_PAGE);
    expect(description).not.toContain('ipa.go.jp');
  });

  test('IPAの試験は次の回の確認でIPAを案内する', async () => {
    const description = await firstStep('応用情報技術者試験', ENDED, AFTER_EXAM);

    expect(description).toContain(IPA_PAGE);
  });

  test.each([
    'ＩＴパスポート試験',
    'プロジェクトマネージャー試験',
    '応用情報技術者試験（AP）',
    '応用情報技術者試験令和8年度',
    '令和8年度 情報処理安全確保支援士試験',
  ])('IPAの試験はIPAの公式ページを案内する: %s', async (examName) => {
    expect(await firstStep(examName)).toContain(IPA_PAGE);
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
  test('配線: ルートから公式ページの出典が下書きに出る', async () => {
    // Far future: the route cannot be given a fixed today.
    const application = '2099年1月27日（火曜日）10時～2099年2月16日（月曜日）17時';
    const exam = '2099年3月3日（火曜日）～2099年3月15日（日曜日）';
    pageBody = `申込受付期間\n${application}\n科目B試験 実施期間\n${exam}`;
    extraction = JSON.stringify({
      application: { page: 1, quote: application },
      exam: [{ page: 1, quote: exam }],
    });

    const draft = await post('応用情報に合格したい');

    expect(applying(draft)[0].dueDate).toBe('2099-01-27');
    expect(notes(draft)).toContain(SCHEDULE_URL);
    expect(draft.deadline).toBe('2099-03-15');
  });

  test('配線: IPA以外の資格はルートの下書きでもIPAを案内しない', async () => {
    reply = model({ examName: '日商簿記検定2級' });

    const draft = await post('簿記に合格したい');

    expect(draft.steps[0].description).toContain('試験の実施団体の公式ページ');
    expect(draft.steps[0].description).not.toContain('ipa.go.jp');
  });

  // The reply above is fixed, so only this notices a field the model is no longer asked for.
  test.each([
    '"examName": string | null',
    '"uses": string[]',
    '"produces": string[]',
    '"exam": "application" | null',
    '資格や試験のゴールでなければ null',
    'exam は "application"、それ以外は null',
    '試験の日程と申込期間の日付は、題名、本文、完了条件、前提に書かない',
  ])('配線: 下書きの指示で %s を求める', async (instruction) => {
    await post('応用情報に合格したい');
    expect(draftPrompt).toContain(instruction);

    await draftRoadmap(
      'x',
      { themes: [], projects: [] },
      { answers: [{ question: 'q', answer: 'a' }], examLookup: async () => ({}) },
    );
    expect(draftPrompt).toContain(instruction);
  });

  test('配線: ルートから作る手順が前に入る', async () => {
    reply = model({
      examName: null,
      steps: [step('間違いノートを見直す', { uses: ['間違いノート'] })],
    });

    const draft = await post('復習したい');

    expect(draft.steps.map((s) => s.title)).toEqual(['間違いノートを作る', '間違いノートを見直す']);
  });
});
