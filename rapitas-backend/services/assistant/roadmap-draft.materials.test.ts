/**
 * roadmap-draft.materials.test
 *
 * A certification goal is planned with named study materials: the scenes of
 * task 2327, their edges, and the wiring from the draft route.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import type { RoadmapDraft, RoadmapRound } from './roadmap-types';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: {
    userSettings: { findFirst: async () => null },
    theme: { findMany: async () => [] },
    project: { findMany: async () => [] },
    category: { findMany: async () => [] },
  },
}));

interface Sent {
  systemPrompt?: string;
  tools?: string;
  messages: { content: string }[];
}
let drafts: Sent[] = [];
let lookups: Sent[] = [];
/** Replies of the drafting calls in order; the last one repeats. */
let replies: string[] = [];
let materialReply = '{"materials":[]}';
let materialFails = false;

mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async (o: Sent) => {
    if (o.tools === 'web') {
      lookups.push(o);
      if (materialFails) throw new Error('search failed');
      return { content: materialReply, tokensUsed: 0 };
    }
    drafts.push(o);
    const content = replies.length > 1 ? replies.shift()! : replies[0];
    return { content, tokensUsed: 0 };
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
    body: '',
    truncated: false,
  }),
}));

const { draftRoadmap } = await import('./roadmap-draft');
const { assistantRoadmapRoutes } = await import('../../routes/ai/assistant-roadmap.routes');

const BOOK = {
  name: 'キタミ式応用情報',
  kind: 'book',
  url: 'https://example.com/kitami',
  reason: '図が多い',
  scope: '全20章',
};
const BOOK2 = { ...BOOK, name: '過去問題集2027', url: 'https://example.com/kakomon' };
const SITE = {
  name: '過去問道場',
  kind: 'site',
  url: 'https://example.com/dojo',
  reason: '無料',
  scope: '過去問80問',
};
const searched = (...materials: unknown[]) => JSON.stringify({ materials });

const step = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  action: `${title}を実行する`,
  done: ['1件終える', '結果を記録する', '見直しを1回する'],
  ...extra,
});
const reading = step('テクノロジ系を読む', { uses: ['参考書'], obtain: ['参考書'] });
const model = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    goal: '応用情報技術者試験に合格する',
    themeChoice: { kind: 'none' },
    projectChoice: { kind: 'none' },
    examName: '応用情報技術者試験 令和8年度後期',
    steps: [reading],
    ...extra,
  });

const EXAM = { start: '2027-02-06', end: '2027-03-15', sourceUrl: 'https://www.ipa.go.jp/x' };
const TODAY = new Date('2026-12-23T03:00:00Z');

const draft = async (round: RoadmapRound = {}) =>
  (await draftRoadmap(
    '応用情報に合格したい',
    { themes: [], projects: [] },
    { today: TODAY, examLookup: async () => ({ exam: EXAM }), ...round },
  )) as RoadmapDraft;

/** What the second call answers with, unlike the first, so its use shows. */
const RANGE = `${BOOK.name}の第1章から第5章を読み終える`;
const redrafted = model({
  steps: [
    step('第1章から第5章を読む', {
      action: `${BOOK.name}の第1章から第5章を通読する`,
      done: [RANGE, '章末問題を20問解く', '間違いを3件記録する'],
      uses: [BOOK.name],
      obtain: [BOOK.name],
    }),
  ],
});

const titles = (d: RoadmapDraft) => d.steps.map((s) => s.title);
const described = (d: RoadmapDraft, title: string) =>
  d.steps.find((s) => s.title === title)?.description ?? '';
const asked = (d: RoadmapDraft) => d.questions.map((q) => q.question);
const BOOK_QUESTION = 'どの参考書を使いますか';
/** What the second drafting call was told. */
const second = () => `${drafts[1].systemPrompt}\n${drafts[1].messages[0].content}`;

beforeEach(() => {
  drafts = [];
  lookups = [];
  replies = [model()];
  materialReply = searched(BOOK, BOOK2, SITE);
  materialFails = false;
});

describe('task 2327 scenes', () => {
  test('場面1: 2回目の指示に教材3件が入る', async () => {
    replies = [model(), redrafted];

    const out = await draft();

    expect(drafts).toHaveLength(2);
    for (const name of [BOOK.name, BOOK2.name, SITE.name]) expect(second()).toContain(name);
    expect(second()).toContain('一般名');
    expect(second()).toContain(EXAM.end);
    expect(out.studyMaterials?.map((m) => m.name)).toEqual([BOOK.name, BOOK2.name, SITE.name]);
    expect(titles(out)).toContain('第1章から第5章を読む');
    expect(titles(out)).not.toContain('テクノロジ系を読む');
    const text = described(out, '第1章から第5章を読む');
    expect(text).toContain(`${BOOK.name}の第1章から第5章を通読する`);
    expect(text).toContain(`- [ ] ${RANGE}`);
    expect(asked(out)).toEqual([]);
  });

  test('場面2: URLの無い教材は一覧に入らない', async () => {
    materialReply = searched(BOOK, { ...BOOK2, url: '' }, SITE);

    const out = await draft();

    expect(out.studyMaterials?.map((m) => m.name)).toEqual([BOOK.name, SITE.name]);
    expect(second()).not.toContain(BOOK2.name);
    expect(described(out, 'テクノロジ系を読む')).toContain('テクノロジ系を読むを実行する');
    expect(asked(out)).toEqual([]);
  });

  test('場面3: 参考書は本の名前の入手手順になる', async () => {
    materialReply = searched(BOOK);

    const out = await draft();

    expect(titles(out)).toContain(`${BOOK.name}を入手する`);
    expect(titles(out)).not.toContain(`${BOOK.name}を作る`);
    expect(titles(out).filter((t) => t.includes('参考書'))).toEqual([]);
    expect(out.steps.at(-1)!.materialNames).toEqual([BOOK.name]);
    expect(described(out, `${BOOK.name}を入手する`)).toContain(`「${BOOK.name}」を入手する`);
    expect(asked(out)).toEqual([]);
  });

  test('場面4: 0件なら質問を足し一般名は残す', async () => {
    materialReply = searched();

    const out = await draft();

    expect(drafts).toHaveLength(1);
    expect(asked(out)).toEqual([BOOK_QUESTION]);
    expect(out.questions[0].options).toEqual(['手元の参考書を使う', 'これから選ぶ']);
    expect(titles(out)).toContain('参考書を入手する');
    expect(described(out, '参考書を入手する')).toContain('「参考書」を入手する');
    expect(out.studyMaterials).toBeUndefined();
  });

  test('場面5: 資格でなければ教材を調べない', async () => {
    replies = [model({ examName: null })];

    const out = await draft();

    expect(lookups).toEqual([]);
    expect(asked(out)).toEqual([]);
    expect(described(out, 'テクノロジ系を読む')).toContain('テクノロジ系を読むを実行する');
    expect(titles(out)).toContain('参考書を入手する');
  });
});

describe('task 2327 edges', () => {
  test('調査が失敗しても下書きは返る', async () => {
    materialFails = true;

    const out = await draft();

    expect(out.steps.length).toBeGreaterThan(0);
    expect(asked(out)).toEqual([BOOK_QUESTION]);
  });

  test('範囲が空の教材は範囲の行を出さない', async () => {
    materialReply = searched({ ...BOOK, scope: '' });

    const out = await draft();

    expect(out.studyMaterials).toHaveLength(1);
    expect(second()).toContain(BOOK.name);
    expect(second()).not.toContain('範囲:');
  });

  test('教材は5件まで', async () => {
    materialReply = searched(...Array.from({ length: 6 }, (_, i) => ({ ...BOOK, name: `本${i}` })));

    const out = await draft();

    expect(out.studyMaterials).toHaveLength(5);
  });

  test('回答済みの教材の質問は足さない', async () => {
    materialReply = searched();

    const out = await draft({ answers: [{ question: BOOK_QUESTION, answer: 'これから選ぶ' }] });

    expect(asked(out)).toEqual([]);
  });

  test('回答が7件あれば質問を足さない', async () => {
    materialReply = searched();
    const answers = Array.from({ length: 7 }, (_, i) => ({ question: `q${i}`, answer: 'a' }));

    const out = await draft({ answers });

    expect(asked(out)).toEqual([]);
  });

  test('一般名は表記の揺れを吸収する', async () => {
    materialReply = searched(SITE);
    replies = [model({ steps: [step('解く', { uses: ['　学習サイト　'] })] })];

    const out = await draft();

    expect(titles(out)).toContain(`${SITE.name}を入手する`);
  });

  test('複合語は置き換えない', async () => {
    materialReply = searched(BOOK);
    replies = [
      model({
        steps: [step('読む', { uses: ['応用情報の参考書'], obtain: ['応用情報の参考書'] })],
      }),
    ];

    const out = await draft();

    expect(titles(out)).toContain('応用情報の参考書を入手する');
    expect(asked(out)).toEqual([]);
  });

  test('種類が合わなければ質問を足す', async () => {
    materialReply = searched(SITE);

    const out = await draft();

    expect(titles(out)).toContain('参考書を入手する');
    expect(asked(out)).toEqual([BOOK_QUESTION]);
  });

  test('下書きし直しが失敗したら1回目を使う', async () => {
    materialReply = searched(BOOK);
    replies = [model(), 'JSONではない'];

    const out = await draft();

    expect(drafts).toHaveLength(2);
    expect(titles(out)).toContain(`${BOOK.name}を入手する`);
    expect(titles(out)).toContain('テクノロジ系を読む');
  });
});

const post = async (body: Record<string, unknown>) => {
  const res = await assistantRoadmapRoutes.handle(
    new Request('http://localhost/assistant/roadmap/draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as { draft?: RoadmapDraft } };
};

describe('task 2327 wiring', () => {
  test('配線: ルートの下書きが試験名だけで教材を調べる', async () => {
    replies = [model({ examName: '架空検定' })];

    await post({ text: '秘密の事情があるので合格したい' });

    expect(lookups).toHaveLength(1);
    expect(lookups[0].tools).toBe('web');
    expect(lookups[0].messages.map((m) => m.content)).toEqual(['試験: 架空検定']);
  });

  test('配線: ルートの下書きに教材と置き換えが出る', async () => {
    replies = [model({ examName: '架空検定' })];
    materialReply = searched(BOOK);

    const { json } = await post({ text: '合格したい' });

    expect(json.draft?.studyMaterials?.[0].url).toBe(BOOK.url);
    expect(json.draft?.steps.map((s) => s.title)).toContain(`${BOOK.name}を入手する`);
  });

  test('回答は7件まで受け付ける', async () => {
    replies = [model({ examName: null })];
    const answers = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ question: `q${i}`, answer: 'a' }));

    expect((await post({ text: 'x', answers: answers(7) })).status).toBe(200);
    expect((await post({ text: 'x', answers: answers(8) })).status).toBe(422);
  });
});
