/**
 * goal-study-router.test
 *
 * HTTP behaviour of the learning-result API through the production entry
 * (organizationDomainRoutes): refusals are 4xx and store nothing, and a saved
 * score reaches the goal's summary.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

type Row = Record<string, unknown>;

interface State {
  configs: Row[];
  results: Row[];
  tasks: Map<number, Row>;
  failWrites: boolean;
}

let state: State;

const human = { agentExecutable: false, theme: null };
function freshState(): State {
  return {
    configs: [],
    results: [],
    failWrites: false,
    tasks: new Map<number, Row>([
      [10, { id: 10, projectId: 1, ...human }],
      [11, { id: 11, projectId: null, ...human }],
      [12, { id: 12, projectId: 1, agentExecutable: true, theme: null }],
      [
        13,
        {
          id: 13,
          projectId: 1,
          agentExecutable: false,
          theme: { isDevelopment: true, workingDirectory: 'C:/repo' },
        },
      ],
      [14, { id: 14, projectId: 2, ...human }],
    ]),
  };
}

const fakePrisma = {
  project: {
    findUnique: async ({ where }: { where: { id: number } }) =>
      where.id === 1 || where.id === 2 ? { id: where.id, workspaceId: 5 } : null,
  },
  task: {
    findUnique: async ({ where }: { where: { id: number } }) => state.tasks.get(where.id) ?? null,
  },
  goalStudyConfig: {
    findUnique: async ({ where }: { where: { projectId: number } }) =>
      state.configs.find((c) => c.projectId === where.projectId) ?? null,
    upsert: async (args: { where: { projectId: number }; create: Row; update: Row }) => {
      if (state.failWrites) throw new Error('disk full');
      const found = state.configs.find((c) => c.projectId === args.where.projectId);
      if (found) return Object.assign(found, args.update);
      const row = { ...args.create };
      state.configs.push(row);
      return row;
    },
  },
  goalStudyResult: {
    create: async ({ data }: { data: Row }) => {
      if (state.failWrites) throw new Error('disk full');
      const row = { id: state.results.length + 1, ...data };
      state.results.push(row);
      return row;
    },
    findMany: async ({ where }: { where: { projectId: number } }) =>
      state.results.filter((r) => r.projectId === where.projectId),
  },
  pomodoroSession: { findMany: async () => [] },
};

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: fakePrisma,
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

// The production entry, so an unregistered study route fails these tests.
const { organizationDomainRoutes } = await import('.');
const { errorHandler } = await import('../../middleware/error-handler');
const { createGoalStudyRouter } = await import('./goal-study-router');

const app = new Elysia().use(errorHandler).use(organizationDomainRoutes);

function send(target: { handle: (r: Request) => Promise<Response> }, method: string) {
  return (path: string, body?: unknown) =>
    target.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
}
const put = send(app, 'PUT');
const post = send(app, 'POST');
const get = send(app, 'GET');

interface Config {
  kinds: { id: string; name: string; passingScore: number; maxScore: number }[];
  fields: { id: string; name: string }[];
}
interface Summary {
  kinds: {
    id: string;
    name: string;
    recent: { score: number; taskId: number | null }[];
    weakestField: { name: string; count: number } | null;
  }[];
}

const KINDS = [
  { name: '科目A', passingScore: 60, maxScore: 100 },
  { name: '科目B', passingScore: 60, maxScore: 100 },
];
const FIELDS = [{ name: 'ネットワーク' }, { name: 'データベース' }];

async function setUp(): Promise<Config> {
  const res = await put('/goals/1/study-config', { kinds: KINDS, fields: FIELDS });
  expect(res.status).toBe(200);
  return (await res.json()) as Config;
}

const attempt = (config: Config, over: Row = {}) => ({
  kindId: config.kinds[0].id,
  score: 62,
  solvedOn: '2026-12-01',
  ...over,
});

const summaryOf = async (goal = 1) =>
  (await (await get(`/goals/${goal}/study-summary`)).json()) as Summary;

beforeEach(() => {
  state = freshState();
});

describe('study config', () => {
  test('保存した種類・合格ライン・満点・分野を読み出せる', async () => {
    const saved = await setUp();
    const res = await get('/goals/1/study-config');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(saved);
    expect(saved.kinds.map((k) => [k.name, k.passingScore, k.maxScore])).toEqual([
      ['科目A', 60, 100],
      ['科目B', 60, 100],
    ]);
    expect(saved.fields.map((f) => f.name)).toEqual(['ネットワーク', 'データベース']);
    expect(new Set([...saved.kinds, ...saved.fields].map((x) => x.id)).size).toBe(4);
    expect(state.configs[0].workspaceId).toBe(5);
  });

  test('未設定のゴールは空の一覧を返し、存在しないゴールは404', async () => {
    expect(await (await get('/goals/2/study-config')).json()).toEqual({
      projectId: 2,
      kinds: [],
      fields: [],
    });
    expect((await get('/goals/9/study-config')).status).toBe(404);
    expect((await put('/goals/9/study-config', { kinds: [], fields: [] })).status).toBe(404);
    expect((await get('/goals/9/study-summary')).status).toBe(404);
    expect((await get('/goals/abc/study-config')).status).toBe(400);
  });

  test('合格ライン0と満点1を受け付ける', async () => {
    const res = await put('/goals/1/study-config', {
      kinds: [{ name: 'x', passingScore: 0, maxScore: 1 }],
      fields: [],
    });
    expect(res.status).toBe(200);
  });

  const kind = (over: Row) => ({
    kinds: [{ name: 'x', passingScore: 1, maxScore: 10, ...over }],
    fields: [],
  });

  test.each([
    ['negative passing', kind({ passingScore: -1 })],
    ['fractional passing', kind({ passingScore: 1.5 })],
    ['string passing', kind({ passingScore: '1' })],
    ['zero max', kind({ maxScore: 0, passingScore: 0 })],
    ['fractional max', kind({ maxScore: 9.5 })],
    ['passing above max', kind({ passingScore: 11 })],
  ])('不正な合格ラインと満点は400で保存しない (%s)', async (_label, body) => {
    const before = await setUp();
    expect((await put('/goals/1/study-config', body)).status).toBe(400);
    expect(await (await get('/goals/1/study-config')).json()).toEqual(before);
  });

  test('32ビット整数を超える値は400で保存しない', async () => {
    const res = await put('/goals/1/study-config', kind({ maxScore: 2147483648 }));
    expect(res.status).toBe(400);
    expect(state.configs).toHaveLength(0);
  });

  test.each([
    ['blank name', kind({ name: ' 　' })],
    ['51 characters', kind({ name: 'a'.repeat(51) })],
    ['non-string name', kind({ name: 3 })],
    ['missing fields list', { kinds: [] }],
    ['kinds not a list', { kinds: {}, fields: [] }],
    ['null item', { kinds: [null], fields: [] }],
  ])('項目の形や名前が不正なら400で保存しない (%s)', async (_label, body) => {
    expect((await put('/goals/1/study-config', body)).status).toBe(400);
    expect(state.configs).toHaveLength(0);
  });

  test('全角半角だけが違う名前は重複として400にする', async () => {
    const res = await put('/goals/1/study-config', {
      kinds: [],
      fields: [{ name: 'DB' }, { name: ' ＤＢ　' }],
    });
    expect(res.status).toBe(400);
    expect(state.configs).toHaveLength(0);
  });

  test('現在の設定に無い ID は400で保存しない', async () => {
    const saved = await setUp();
    const unknown = { kinds: [{ ...saved.kinds[0], id: 'nope' }], fields: [] };
    expect((await put('/goals/1/study-config', unknown)).status).toBe(400);
    const twice = { kinds: [saved.kinds[0], { ...saved.kinds[1], id: saved.kinds[0].id }] };
    expect((await put('/goals/1/study-config', { ...twice, fields: [] })).status).toBe(400);
    expect(await (await get('/goals/1/study-config')).json()).toEqual(saved);
  });

  test('設定を2回保存しても1行のままになる', async () => {
    const saved = await setUp();
    expect((await put('/goals/1/study-config', saved)).status).toBe(200);
    expect(state.configs).toHaveLength(1);
    expect(await (await get('/goals/1/study-config')).json()).toEqual(saved);
  });
});

describe('saving a result', () => {
  test('場面7: 範囲外または整数でない点数は400で保存しない', async () => {
    const config = await setUp();
    for (const score of [-1, 101, 61.5, '62', null, undefined]) {
      expect((await post('/tasks/10/study-results', attempt(config, { score }))).status).toBe(400);
    }
    expect(state.results).toHaveLength(0);
  });

  test('点数は0と満点ちょうどを受け付ける', async () => {
    const config = await setUp();
    for (const score of [0, 100]) {
      expect((await post('/tasks/10/study-results', attempt(config, { score }))).status).toBe(200);
    }
    expect(state.results).toHaveLength(2);
  });

  test('場面8: 一覧に無い種類は400で保存しない', async () => {
    const config = await setUp();
    const res = await post('/tasks/10/study-results', attempt(config, { kindId: 'nope' }));
    expect(res.status).toBe(400);
    expect(state.results).toHaveLength(0);
  });

  test('場面9: 一覧に無い分野と同じ分野の重複は400で保存しない', async () => {
    const config = await setUp();
    const fieldId = config.fields[0].id;
    for (const mistakes of [
      [{ fieldId: 'nope', count: 1 }],
      [
        { fieldId, count: 1 },
        { fieldId, count: 2 },
      ],
      [{ fieldId, count: -1 }],
      [{ fieldId, count: 1.5 }],
      [{ fieldId, count: '1' }],
      [{ fieldId, count: 2147483648 }],
      [null],
      { [fieldId]: 1 },
    ]) {
      const res = await post('/tasks/10/study-results', attempt(config, { mistakes }));
      expect(res.status).toBe(400);
    }
    expect(state.results).toHaveLength(0);
  });

  test('場面10: ゴールにつながらないタスクは400で保存しない', async () => {
    const config = await setUp();
    expect((await post('/tasks/11/study-results', attempt(config))).status).toBe(400);
    expect(state.results).toHaveLength(0);
  });

  test('エージェントが進めるタスクと、設定の無いゴールは400で保存しない', async () => {
    const config = await setUp();
    for (const task of [12, 13, 14]) {
      expect((await post(`/tasks/${task}/study-results`, attempt(config))).status).toBe(400);
    }
    expect(state.results).toHaveLength(0);
  });

  test('存在しないタスクは404、不正なIDは400', async () => {
    const config = await setUp();
    expect((await post('/tasks/99/study-results', attempt(config))).status).toBe(404);
    expect((await post('/tasks/abc/study-results', attempt(config))).status).toBe(400);
  });

  test('本文が項目の形でなければ400で保存しない', async () => {
    await setUp();
    for (const body of [null, [], 1, 'x', undefined]) {
      expect((await post('/tasks/10/study-results', body)).status).toBe(400);
      expect((await put('/goals/2/study-config', body)).status).toBe(400);
    }
    expect(state.results).toHaveLength(0);
    expect(state.configs).toHaveLength(1);
  });

  test('間違えた数の空と省略は0として保存する', async () => {
    const config = await setUp();
    const [net, db] = config.fields;
    for (const mistakes of [
      undefined,
      null,
      [],
      [{ fieldId: net.id, count: null }],
      [{ fieldId: net.id, count: '' }, { fieldId: db.id }],
    ]) {
      const res = await post('/tasks/10/study-results', attempt(config, { mistakes }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { mistakes: unknown }).mistakes).toEqual([
        { fieldId: net.id, count: 0 },
        { fieldId: db.id, count: 0 },
      ]);
    }
  });

  test('1つのタスクに複数回残せる', async () => {
    const config = await setUp();
    await post('/tasks/10/study-results', attempt(config));
    await post('/tasks/10/study-results', attempt(config));
    expect(state.results).toHaveLength(2);
    expect(state.results[0]).toMatchObject({ projectId: 1, taskId: 10, workspaceId: 5 });
  });

  test('実在しない日と未来の日は400で保存しない', async () => {
    const config = await setUp();
    for (const solvedOn of ['2026-02-30', '2999-01-01', '2026-2-1', '2026-12-01T00:00', 20261201]) {
      const res = await post('/tasks/10/study-results', attempt(config, { solvedOn }));
      expect(res.status).toBe(400);
    }
    expect(state.results).toHaveLength(0);
  });

  test('日本時間で日付が変わる前後を正しく判定する', async () => {
    const config = await setUp();
    const at = (iso: string) =>
      send(
        new Elysia()
          .use(errorHandler)
          .use(createGoalStudyRouter(fakePrisma as never, () => new Date(iso))),
        'POST',
      )('/tasks/10/study-results', attempt(config, { solvedOn: '2026-12-02' }));
    expect((await at('2026-12-01T14:59:59Z')).status).toBe(400);
    expect(state.results).toHaveLength(0);
    expect((await at('2026-12-01T15:00:00Z')).status).toBe(200);
  });

  test('保存に失敗したら成功の応答を返さない', async () => {
    const config = await setUp();
    state.failWrites = true;
    expect((await post('/tasks/10/study-results', attempt(config))).status).toBe(500);
    expect((await put('/goals/1/study-config', config)).status).toBe(500);
    expect(state.results).toHaveLength(0);
  });
});

describe('study summary', () => {
  test('保存した科目Aの62点が集計の直近3回に出る', async () => {
    const config = await setUp();
    const mistakes = [{ fieldId: config.fields[1].id, count: 4 }];
    await post('/tasks/10/study-results', attempt(config, { mistakes }));
    const [a, b] = (await summaryOf()).kinds;
    expect(a.name).toBe('科目A');
    expect(a.recent.map((r) => r.score)).toEqual([62]);
    expect(a.weakestField).toMatchObject({ name: 'データベース', count: 4 });
    expect(b.recent).toEqual([]);
  });

  test('改名は過去の結果を引き継ぎ、外した種類の結果は集計に出さず記録は残す', async () => {
    const config = await setUp();
    await post('/tasks/10/study-results', attempt(config));
    const [a, b] = config.kinds;
    await put('/goals/1/study-config', { ...config, kinds: [{ ...a, name: '午前' }, b] });
    expect((await summaryOf()).kinds[0]).toMatchObject({ name: '午前', recent: [{ score: 62 }] });
    await put('/goals/1/study-config', { ...config, kinds: [b] });
    expect((await summaryOf()).kinds.map((k) => k.recent)).toEqual([[]]);
    expect(state.results).toHaveLength(1);
  });

  test('タスクを移しても結果は記録時のゴールに残る', async () => {
    const config = await setUp();
    await post('/tasks/10/study-results', attempt(config));
    state.tasks.set(10, { id: 10, projectId: 2, ...human });
    expect((await summaryOf()).kinds[0].recent.map((r) => r.taskId)).toEqual([10]);
    expect((await summaryOf(2)).kinds).toEqual([]);
  });
});
