/**
 * contradiction.test-support
 *
 * Module mocks and shared state for contradiction.test. Importing this file
 * registers the mocks (mock.module is process-global), so the test must import
 * the module under test dynamically afterwards.
 */
import { mock } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

/** Timeline event recorder. */
export const appendEvent = mock(() => Promise.resolve({ id: 1 }));
mock.module('./timeline', () => ({ appendEvent }));

interface EntryLike {
  id: number;
  title: string;
  content: string;
  decayScore: number;
  contentHash: string;
  sourceType?: string;
  validationStatus?: string;
  entryVersion?: number;
}

// Distinct wording per id so isNearDuplicatePair's bigram-Jaccard check does
// not flag the pair as a paraphrase before the LLM branch under test runs.
const WORDING: Record<number, { title: string; content: string }> = {
  1: { title: 'postgres接続プール枯渇の対処', content: 'コネクションプールの上限を引き上げる' },
  2: { title: 'フロントエンドi18nキー欠落', content: '翻訳ファイルにキーを追加する' },
};

/** Build a knowledge entry fixture. */
export function entry(id: number, overrides: Partial<EntryLike> = {}): EntryLike {
  const w = WORDING[id] ?? { title: `entry-${id}`, content: `content-${id}` };
  return {
    id,
    title: w.title,
    content: w.content,
    decayScore: 0.5,
    contentHash: `hash-${id}`,
    ...overrides,
  };
}

/** Mutable mock state; properties are reassigned by tests. */
export const state = {
  entries: new Map<number, EntryLike>(),
  searchResults: [] as Array<{ knowledgeEntryId: number }>,
  aiResponse: '判定: NO_CONTRADICTION',
  beforeVerdict: undefined as (() => void) | undefined,
  existingContradiction: null as Record<string, unknown> | null,
  openCount: 0,
};

mock.module('./rag/search', () => ({
  vectorSearch: mock(() => Promise.resolve(state.searchResults)),
}));

/** LLM call mock returning `state.aiResponse`. */
export const sendAIMessage = mock(() => {
  state.beforeVerdict?.();
  return Promise.resolve({ content: state.aiResponse });
});
mock.module('../../utils/ai-client', () => ({ sendAIMessage }));

export const contradictionCreateCalls: Array<Record<string, unknown>> = [];
export const contradictionDeleteCalls: Array<{ where: { id: number } }> = [];

export const entryUpdateMany = mock(
  ({
    where,
  }: {
    where: {
      id: number | { in: number[] };
      entryVersion?: number;
      validationStatus?: { not: string };
    };
  }) => {
    if (typeof where.id !== 'number') return Promise.resolve({ count: 2 });
    const row = state.entries.get(where.id);
    const current =
      row &&
      row.entryVersion === where.entryVersion &&
      row.validationStatus !== where.validationStatus?.not;
    return Promise.resolve({ count: current ? 1 : 0 });
  },
);

const models = {
  knowledgeEntry: {
    findUnique: mock((args: { where: { id: number } }) =>
      Promise.resolve(state.entries.get(args.where.id) ?? null),
    ),
    update: mock(() => Promise.resolve({})),
    updateMany: entryUpdateMany,
  },
  knowledgeContradiction: {
    count: mock(() => Promise.resolve(state.openCount)),
    findFirst: mock(() => Promise.resolve(state.existingContradiction)),
    create: mock((args: { data: Record<string, unknown> }) => {
      contradictionCreateCalls.push(args.data);
      return Promise.resolve({ id: 1, ...args.data });
    }),
    delete: mock((args: { where: { id: number } }) => {
      contradictionDeleteCalls.push(args);
      return Promise.resolve({ id: args.where.id });
    }),
  },
};
mock.module('../../config/database', () => ({
  prisma: { ...models, $transaction: async (fn: (tx: typeof models) => unknown) => fn(models) },
}));

/** Structured CONTRADICTION response with both claims well over the length gate. */
export function structuredContradiction(
  confidence: number,
  description = '数値が食い違う',
): string {
  return [
    '判定: CONTRADICTION',
    '種類: factual',
    '対立命題A: エントリAはコネクションプールの上限を引き上げるべきだと明確に主張している',
    '対立命題B: エントリBはコネクションプールの上限を下げるべきだと明確に主張している',
    '引用箇所A: services/db/pool.ts:12',
    '引用箇所B: docs/db.md',
    '適用時点A: 2026-09',
    '適用時点B: 2026-08',
    'コード版A: abc123',
    'コード版B: def456',
    `確信度: ${confidence}`,
    `説明: ${description}`,
  ].join('\n');
}

/** Restore the default two-entry fixture and clear recorded calls. */
export function resetMocks(): void {
  state.entries = new Map([
    [1, entry(1)],
    [2, entry(2)],
  ]);
  state.searchResults = [{ knowledgeEntryId: 2 }];
  state.existingContradiction = null;
  state.openCount = 0;
  state.aiResponse = '判定: NO_CONTRADICTION';
  state.beforeVerdict = undefined;
  contradictionCreateCalls.length = 0;
  contradictionDeleteCalls.length = 0;
  sendAIMessage.mockClear();
  entryUpdateMany.mockClear();
  appendEvent.mockClear();
}
