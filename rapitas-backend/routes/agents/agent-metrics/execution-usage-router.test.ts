/**
 * GET /agent-metrics/execution-usage tests (task 1740)
 *
 * Response contract, excluded fields, toolProfile nullability, filtering and
 * paging, and parameter validation. Prisma is an in-memory fake and tool-call
 * records live in a temporary directory; no real DB or log directory is used.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SECRET = 'secret_marker';
const SINCE = '2026-12-02T15:28:00.000Z';

interface FindArgs {
  where: { createdAt: { gte: Date; lte: Date }; id?: { gt: number } };
  orderBy?: { id: 'asc' | 'desc' };
  take?: number;
  select: Record<string, unknown>;
}

let rows: Array<ReturnType<typeof makeRow>> = [];

const inRange = (where: FindArgs['where']) =>
  rows.filter(
    (r) =>
      r.createdAt >= where.createdAt.gte &&
      r.createdAt <= where.createdAt.lte &&
      (where.id === undefined || r.id > where.id.gt),
  );

// Applies where / orderBy / take for real so a query that forgets one fails here.
const findMany = mock(async (args: FindArgs) => {
  const found = inRange(args.where);
  if (args.orderBy) {
    const sign = args.orderBy.id === 'asc' ? 1 : -1;
    found.sort((a, b) => sign * (a.id - b.id));
  }
  return found.slice(0, args.take);
});
const count = mock(async (args: Pick<FindArgs, 'where'>) => inRange(args.where).length);
const findUniqueAgent = mock(async () => null);
const logError = mock((..._args: unknown[]) => {});

mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: { agentExecution: { findMany, count }, aIAgentConfig: { findUnique: findUniqueAgent } },
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: logError, warn: () => {}, debug: () => {} }),
}));

const { createExecutionUsageRouter } = await import('./execution-usage-router');
const { createTurnProfileStore } =
  await import('../../../services/workflow/execution-turn-profile');
const { agentMetricsRouter } = await import('./router');

/** A row carrying markers in every column the API must not expose. */
function makeRow(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    status: 'completed',
    createdAt: new Date('2026-12-03T00:00:00.000Z'),
    startedAt: new Date('2026-12-03T00:00:01.000Z') as Date | null,
    completedAt: new Date('2026-12-03T00:05:00.000Z') as Date | null,
    modelName: 'model-x' as string | null,
    claudeSessionId: 'session-x' as string | null,
    llmCallCount: 12,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadInputTokens: 3000,
    cacheCreationInputTokens: 40,
    command: SECRET,
    output: SECRET,
    errorMessage: SECRET,
    question: SECRET,
    artifacts: SECRET,
    executionLogs: [{ logChunk: SECRET }],
    agentConfig: { agentType: 'claude-code', installPath: SECRET } as {
      agentType: string;
      installPath: string;
    } | null,
    session: {
      mode: 'workflow-implementer' as string | null,
      worktreePath: SECRET,
      config: { taskId: 100 + id, task: { themeId: 7 as number | null, description: SECRET } },
    },
    ...over,
  };
}

const WINDOW = 'from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z';
let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'execution-usage-'));
  rows = [];
  findMany.mockClear();
  count.mockClear();
  findUniqueAgent.mockClear();
  logError.mockClear();
});
afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

const store = (readFile?: (file: string) => string) =>
  createTurnProfileStore({ baseDir, readFile });

async function get(query: string, usedStore = store()) {
  const app = createExecutionUsageRouter(() => usedStore);
  const res = await app.handle(new Request(`http://localhost/execution-usage?${query}`));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

describe('response contract', () => {
  test('returns exactly the contracted keys and values', async () => {
    rows = [makeRow(1)];
    const recorder = store();
    recorder.recordToolCall(1, 'Read', { file_path: `${SECRET}.ts`, offset: SECRET });
    recorder.recordToolCall(1, 'Read', { file_path: `${SECRET}.ts`, offset: SECRET });
    recorder.recordToolCall(1, 'Read', { file_path: `${SECRET}.ts`, offset: 5 });
    recorder.recordToolCall(1, 'Grep', { pattern: SECRET });
    recorder.recordToolCall(1, 'Bash', { command: SECRET });
    recorder.recordToolCall(1, 'Edit', { file_path: SECRET });
    recorder.recordToolCall(1, 'WebFetch', { url: SECRET });

    const { status, body, text } = await get(WINDOW);

    expect(status).toBe(200);
    expect(body).toEqual({
      success: true,
      recordingSince: SINCE,
      total: 1,
      nextAfterId: null,
      executions: [
        {
          id: 1,
          taskId: 101,
          themeId: 7,
          role: 'implementer',
          agentType: 'claude-code',
          modelName: 'model-x',
          claudeSessionId: 'session-x',
          status: 'completed',
          createdAt: '2026-12-03T00:00:00.000Z',
          startedAt: '2026-12-03T00:00:01.000Z',
          completedAt: '2026-12-03T00:05:00.000Z',
          llmCallCount: 12,
          inputTokens: 10,
          outputTokens: 20,
          cacheReadInputTokens: 3000,
          cacheCreationInputTokens: 40,
          toolProfile: {
            total: 7,
            byCategory: { read: 3, search: 1, command: 1, edit: 1, other: 1 },
            totalReads: 3,
            distinctFiles: 1,
            repeatReads: 2,
            identicalRepeatReads: 1,
            truncated: false,
            corruptLines: 0,
          },
        },
      ],
    });
    // Neither row columns nor recorded paths / ranges reach the response.
    expect(text.toLowerCase()).not.toContain(SECRET);
  });

  test('does not select the columns holding prompts, output, logs or paths', async () => {
    await get(WINDOW);
    const select = findMany.mock.calls[0][0].select;
    for (const column of [
      'command',
      'output',
      'errorMessage',
      'question',
      'questionDetails',
      'artifacts',
      'executionLogs',
    ]) {
      expect(select).not.toHaveProperty(column);
    }
    expect(select.agentConfig).toEqual({ select: { agentType: true } });
    expect(select.session).toEqual({
      select: {
        mode: true,
        config: { select: { taskId: true, task: { select: { themeId: true } } } },
      },
    });
  });

  test('keeps nulls and zeros of a bare row', async () => {
    const bare = makeRow(2, {
      status: 'running',
      startedAt: null,
      completedAt: null,
      modelName: null,
      claudeSessionId: null,
      agentConfig: null,
      llmCallCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    bare.session.mode = null;
    bare.session.config.task.themeId = null;
    rows = [bare];

    const { body } = await get(WINDOW);

    expect(body.executions[0]).toMatchObject({
      themeId: null,
      role: 'other',
      agentType: null,
      modelName: null,
      claudeSessionId: null,
      status: 'running',
      startedAt: null,
      completedAt: null,
      llmCallCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      toolProfile: null,
    });
  });

  test('is an empty page when nothing matches', async () => {
    const { body } = await get(WINDOW);
    expect(body).toEqual({
      success: true,
      recordingSince: SINCE,
      total: 0,
      nextAfterId: null,
      executions: [],
    });
  });
});

describe('toolProfile', () => {
  const at = (ms: number) => new Date(new Date(SINCE).getTime() + ms);

  test.each([
    ['記録ファイルなし', at(1000), false, null],
    ['startedAt が null', null, true, null],
    ['recordingSince の直前', at(-1), true, null],
    ['recordingSince ちょうど', at(0), true, 1],
  ])('%s', async (_name, startedAt, recorded, total) => {
    rows = [makeRow(1, { startedAt })];
    if (recorded) store().recordToolCall(1, 'Bash', {});

    const { status, body } = await get(WINDOW);

    expect(status).toBe(200);
    expect(body.executions[0].toolProfile?.total ?? null).toBe(total);
  });

  test('passes through the truncation flag and corrupt lines', async () => {
    rows = [makeRow(1)];
    mkdirSync(join(baseDir, 'tool-calls'), { recursive: true });
    appendFileSync(join(baseDir, 'tool-calls', '1.ndjson'), '{"truncated":true}\n{"to\n');

    const { body } = await get(WINDOW);

    expect(body.executions[0].toolProfile).toMatchObject({
      total: 0,
      truncated: true,
      corruptLines: 1,
    });
  });

  const failing = (code: string) =>
    store(() => {
      throw Object.assign(new Error(`${code}: ${SECRET}/1.ndjson`), { code });
    });
  const directory = () => {
    mkdirSync(join(baseDir, 'tool-calls', '1.ndjson'), { recursive: true });
    return store();
  };

  test.each([
    ['EACCES', () => failing('EACCES')],
    ['EPERM', () => failing('EPERM')],
    ['記録の位置がディレクトリ', directory],
  ])('読み取り失敗(%s)は500でログに残し、詳細を返さない', async (_name, makeStore) => {
    rows = [makeRow(1)];

    const { status, body, text } = await get(WINDOW, makeStore());

    expect(status).toBe(500);
    expect(body).toEqual({ success: false, error: 'Failed to fetch execution usage' });
    expect(text).not.toContain('ndjson');
    expect(logError).toHaveBeenCalledTimes(1);
  });

  test('a database failure is a 500 without the error text', async () => {
    count.mockImplementationOnce(() => Promise.reject(new Error(SECRET)));
    const { status, text } = await get(WINDOW);
    expect(status).toBe(500);
    expect(text).not.toContain(SECRET);
    expect(logError).toHaveBeenCalledTimes(1);
  });
});

describe('filtering and paging', () => {
  const onDay = (id: number, day: string) => makeRow(id, { createdAt: new Date(day) });
  const ids = (body: { executions: Array<{ id: number }> }) => body.executions.map((e) => e.id);

  test('includes both ends of from/to and nothing outside', async () => {
    rows = [
      onDay(4, '2026-12-05T00:00:00.001Z'),
      onDay(3, '2026-12-05T00:00:00.000Z'),
      onDay(1, '2026-12-03T23:59:59.999Z'),
      onDay(2, '2026-12-04T00:00:00.000Z'),
    ];

    const { body } = await get('from=2026-12-04T00:00:00Z&to=2026-12-05T00:00:00Z');

    expect(ids(body)).toEqual([2, 3]);
    expect(body.total).toBe(2);
  });

  test.each([
    [5, [[1, 2], [3, 4], [5]]],
    [
      4,
      [
        [1, 2],
        [3, 4],
      ],
    ],
  ])('walks %i rows by nextAfterId without gaps or duplicates', async (size, pages) => {
    rows = [3, 5, 1, 4, 2].filter((id) => id <= size).map((id) => makeRow(id));
    const seen: number[][] = [];
    let afterId: number | null = 0;

    while (afterId !== null && seen.length < 10) {
      const { body } = await get(`${WINDOW}&limit=2&afterId=${afterId}`);
      expect(body.total).toBe(size);
      seen.push(ids(body));
      afterId = body.nextAfterId;
    }

    expect(seen).toEqual(pages);
  });

  test.each([
    ['', 101],
    ['&limit=1', 2],
    ['&limit=200', 201],
    ['&limit=999', 201],
  ])('limit "%s" takes %i rows', async (query, take) => {
    await get(`${WINDOW}${query}`);
    expect(findMany.mock.calls[0][0].take).toBe(take);
    expect(findMany.mock.calls[0][0].where.id).toEqual({ gt: 0 });
  });
});

describe('parameter validation', () => {
  const from = 'from=2026-12-01T00:00:00Z';
  const to = 'to=2026-12-31T00:00:00Z';
  const withFrom = (value: string) => `from=${encodeURIComponent(value)}&${to}`;

  test.each([
    [to, 'from'],
    [from, 'to'],
    [withFrom(''), 'from'],
    [withFrom('2026-12-01'), 'from'],
    [withFrom('2026-12-01T00:00:00'), 'from'],
    [withFrom('2026-02-30T00:00:00Z'), 'from'],
    [withFrom('2026-12-01T24:00:00Z'), 'from'],
    [withFrom('2026-12-01T00:00:00+24:00'), 'from'],
    [withFrom('yesterday'), 'from'],
    // An unencoded "+" arrives as a space.
    [`from=2026-12-01T00:00:00+09:00&${to}`, 'from'],
    [`${from}&to=2026-13-01T00:00:00Z`, 'to'],
    [`from=2026-12-31T00:00:00.001Z&${to}`, 'from'],
    [`${from}&${to}&afterId=-1`, 'afterId'],
    [`${from}&${to}&afterId=1.5`, 'afterId'],
    [`${from}&${to}&afterId=`, 'afterId'],
    [`${from}&${to}&afterId=2147483648`, 'afterId'],
    [`${from}&${to}&limit=0`, 'limit'],
    [`${from}&${to}&limit=-1`, 'limit'],
    [`${from}&${to}&limit=1e2`, 'limit'],
    [`${from}&${to}&limit=0x10`, 'limit'],
    [`${from}&${to}&limit=`, 'limit'],
  ])('%s is a 400 for %s', async (query, name) => {
    const { status, body } = await get(query);
    expect(status).toBe(400);
    expect(body).toEqual({ success: false, error: `Invalid ${name}` });
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
  });

  test.each([
    [`from=2026-12-31T00:00:00Z&${to}`],
    [withFrom('2026-12-01T09:00+09:00')],
    [withFrom('2028-02-29T00:00:00.000-05:00').replace(to, 'to=2028-03-01T00:00:00Z')],
    [`${from}&${to}&afterId=2147483647`],
  ])('%s is accepted', async (query) => {
    expect((await get(query)).status).toBe(200);
  });
});

describe('mounting in agentMetricsRouter', () => {
  test('is matched before /:agentId', async () => {
    const res = await agentMetricsRouter.handle(
      new Request(`http://localhost/agent-metrics/execution-usage?${WINDOW}`),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, executions: [] });
    expect(findUniqueAgent).not.toHaveBeenCalled();
  });
});
