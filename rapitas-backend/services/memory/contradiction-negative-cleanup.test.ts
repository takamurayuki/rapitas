/**
 * contradiction-negative-cleanup.test
 *
 * Verifies the cleanup of stored contradiction rows whose description denies the
 * contradiction. Prisma is an in-memory fake that evaluates the where clauses
 * and throws on anything it does not understand. Own file — mock.module is
 * process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));

interface Row {
  id: number;
  entryAId: number;
  entryBId: number;
  description: string | null;
  claimA: string | null;
  resolution: string | null;
  resolvedAt: Date | null;
  needsReview: boolean;
}

interface Entry {
  id: number;
  content: string;
  validationStatus: string;
  forgettingStage: string;
}

let rows: Row[] = [];
let entries: Entry[] = [];
const rowWrites: Array<Record<string, unknown>> = [];
const entryWrites: Array<Record<string, unknown>> = [];
/** Transaction number (1-based) that fails after doing its writes. */
let failingTransaction = 0;
let transactionCount = 0;
let failCandidateRead = false;

type Where = Record<string, unknown>;

function matchesField(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object') return value === condition;
  return Object.entries(condition as Where).every(([op, arg]) => {
    if (op === 'in') return (arg as unknown[]).includes(value);
    if (op === 'not') return value !== arg;
    if (op === 'contains') return typeof value === 'string' && value.includes(arg as string);
    throw new Error(`unsupported operator: ${op}`);
  });
}

function matchesRow(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'OR') return (condition as Where[]).some((w) => matchesRow(row, w));
    if (!(key in row)) throw new Error(`unsupported row key: ${key}`);
    return matchesField(row[key as keyof Row], condition);
  });
}

function matchesEntry(entry: Entry, where: Where): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'contradictions' || key === 'contradictedBy') {
      const side = key === 'contradictions' ? 'entryAId' : 'entryBId';
      const { none } = condition as { none: Where };
      return !rows.some((r) => r[side] === entry.id && matchesRow(r, none));
    }
    if (!(key in entry)) throw new Error(`unsupported entry key: ${key}`);
    return matchesField(entry[key as keyof Entry], condition);
  });
}

const db = {
  knowledgeContradiction: {
    findMany: mock(({ where }: { where: Where }) => {
      if (failCandidateRead) return Promise.reject(new Error('read failed'));
      return Promise.resolve(rows.filter((r) => matchesRow(r, where)).map((r) => ({ ...r })));
    }),
    updateMany: mock(({ where, data }: { where: Where; data: Partial<Row> }) => {
      const hit = rows.filter((r) => matchesRow(r, where));
      for (const r of hit) Object.assign(r, data);
      rowWrites.push(data);
      return Promise.resolve({ count: hit.length });
    }),
  },
  knowledgeEntry: {
    updateMany: mock(({ where, data }: { where: Where; data: Partial<Entry> }) => {
      const hit = entries.filter((e) => matchesEntry(e, where));
      for (const e of hit) Object.assign(e, data);
      entryWrites.push(data);
      return Promise.resolve({ count: hit.length });
    }),
  },
};

mock.module('../../config/database', () => ({
  prisma: {
    ...db,
    $transaction: async (fn: (tx: typeof db) => Promise<unknown>) => {
      const snapshot = { rows: structuredClone(rows), entries: structuredClone(entries) };
      transactionCount++;
      const result = await fn(db);
      if (transactionCount === failingTransaction) {
        rows = snapshot.rows;
        entries = snapshot.entries;
        throw new Error('commit failed');
      }
      return result;
    },
  },
}));

const { cleanupNegativeContradictions } = await import('./contradiction-negative-cleanup');

const DENIAL = 'どちらのエントリにも矛盾がない';
const OLD_DATE = new Date('2026-10-01T00:00:00Z');

function row(id: number, overrides: Partial<Row> = {}): Row {
  return {
    id,
    entryAId: id * 10,
    entryBId: id * 10 + 1,
    description: DENIAL,
    claimA: 'エントリAの主張',
    resolution: null,
    resolvedAt: null,
    needsReview: false,
    ...overrides,
  };
}

function entry(id: number, overrides: Partial<Entry> = {}): Entry {
  return {
    id,
    content: `content-${id}`,
    validationStatus: 'conflict',
    forgettingStage: 'active',
    ...overrides,
  };
}

/** Seed rows plus a default conflict entry for every referenced id. */
function seed(newRows: Row[], overrides: Entry[] = []): void {
  rows = newRows;
  const ids = new Set(newRows.flatMap((r) => [r.entryAId, r.entryBId]));
  entries = [...ids].map((id) => overrides.find((e) => e.id === id) ?? entry(id));
}

const statusOf = (id: number) => entries.find((e) => e.id === id)!.validationStatus;
const rowOf = (id: number) => rows.find((r) => r.id === id)!;

function expectDismissed(id: number): void {
  expect(rowOf(id).resolution).toBe('dismiss');
  expect(rowOf(id).resolvedAt).toBeInstanceOf(Date);
  expect(rowOf(id).needsReview).toBe(false);
}

beforeEach(() => {
  rows = [];
  entries = [];
  rowWrites.length = 0;
  entryWrites.length = 0;
  failingTransaction = 0;
  transactionCount = 0;
  failCandidateRead = false;
});

describe('cleanupNegativeContradictions', () => {
  test('該当行は元の解消状態にかかわらず dismiss・解消日あり・needsReview=false になる', async () => {
    seed([
      row(1),
      row(2, { needsReview: true }),
      row(3, { resolution: 'keep_a', resolvedAt: OLD_DATE }),
      row(4, { resolution: 'dismiss', resolvedAt: OLD_DATE, needsReview: true }),
      row(5, { description: '両立するため矛盾しない', resolution: 'escalated_to_hypothesis' }),
      row(6, { claimA: null }), // claimA を持たない旧い行
    ]);

    const result = await cleanupNegativeContradictions();

    for (const id of [1, 2, 3, 4, 5, 6]) expectDismissed(id);
    expect(result).toEqual({ rowsDismissed: 6, datesFilled: 0, entriesReverted: 12 });
  });

  test('解消済みの dismiss 行は変えず、解消日が無い行は日付だけ埋め、知識は変えない', async () => {
    seed([
      row(1, { resolution: 'dismiss', resolvedAt: OLD_DATE }),
      row(2, { resolution: 'dismiss' }),
    ]);

    const result = await cleanupNegativeContradictions();

    expect(rowOf(1).resolvedAt).toEqual(OLD_DATE);
    expectDismissed(2);
    expect(result).toEqual({ rowsDismissed: 0, datesFilled: 1, entriesReverted: 0 });
    expect(entryWrites).toEqual([]);
    expect(statusOf(20)).toBe('conflict');
  });

  test('claimA の写しと2語以外の言い回しと説明なしは対象外', async () => {
    const claim = '他方とは矛盾しないという主張';
    seed([
      row(1, { description: claim, claimA: claim }),
      row(2, { description: '両者に矛盾はない' }),
      row(3, { description: null, claimA: null }),
    ]);
    const before = structuredClone({ rows, entries });

    const result = await cleanupNegativeContradictions();

    expect({ rows, entries }).toEqual(before);
    expect(result).toEqual({ rowsDismissed: 0, datesFilled: 0, entriesReverted: 0 });
  });

  test('conflict と validated だけが pending になり、本文と件数は変わらない', async () => {
    seed(
      [row(1), row(2), row(3), row(4, { entryAId: 40, entryBId: 41 })],
      [
        entry(10),
        entry(11, { validationStatus: 'validated' }),
        entry(20, { validationStatus: 'rejected' }),
        entry(21, { forgettingStage: 'archived' }),
      ],
    );
    // 30 は A 側、31 は B 側に本物の未解決行を持つ。
    rows.push(
      row(8, { entryAId: 30, entryBId: 99, description: '数値が食い違う' }),
      row(9, { entryAId: 98, entryBId: 31, description: '数値が食い違う' }),
    );
    const contents = entries.map((e) => e.content);

    await cleanupNegativeContradictions();

    expect(statusOf(10)).toBe('pending');
    expect(statusOf(11)).toBe('pending');
    expect(statusOf(20)).toBe('rejected');
    expect(statusOf(21)).toBe('conflict');
    expect(statusOf(30)).toBe('conflict');
    expect(statusOf(31)).toBe('conflict');
    expect(statusOf(40)).toBe('pending');
    expect(entries.map((e) => e.content)).toEqual(contents);
    expect(rows).toHaveLength(6);
    expect(entryWrites.every((d) => d.validationStatus === 'pending')).toBe(true);
  });

  test('同じ知識の否定行が塊をまたいでも最後に pending になる', async () => {
    seed([row(1, { entryAId: 10, entryBId: 11 }), row(2, { entryAId: 12, entryBId: 10 })]);

    const result = await cleanupNegativeContradictions({ chunkSize: 1 });

    expect(statusOf(10)).toBe('pending');
    expect(result).toEqual({ rowsDismissed: 2, datesFilled: 0, entriesReverted: 3 });
  });

  test('2回目の実行は何も更新しない', async () => {
    seed([row(1), row(2, { resolution: 'dismiss' })]);
    await cleanupNegativeContradictions();
    rowWrites.length = 0;
    entryWrites.length = 0;

    const second = await cleanupNegativeContradictions();

    expect(second).toEqual({ rowsDismissed: 0, datesFilled: 0, entriesReverted: 0 });
    expect(rowWrites).toEqual([]);
    expect(entryWrites).toEqual([]);
  });

  test('対象0件ではトランザクションを開かない', async () => {
    const result = await cleanupNegativeContradictions();
    expect(result).toEqual({ rowsDismissed: 0, datesFilled: 0, entriesReverted: 0 });
    expect(transactionCount).toBe(0);
  });

  test('候補の読み取りに失敗したら何も更新せず例外を返す', async () => {
    seed([row(1)]);
    failCandidateRead = true;

    await expect(cleanupNegativeContradictions()).rejects.toThrow('read failed');

    expect(rowWrites).toEqual([]);
    expect(entryWrites).toEqual([]);
  });

  test('途中の塊が失敗しても、再実行で残りが片付く', async () => {
    seed([row(1, { entryAId: 10, entryBId: 11 }), row(2, { entryAId: 10, entryBId: 12 })]);
    failingTransaction = 2;

    await expect(cleanupNegativeContradictions({ chunkSize: 1 })).rejects.toThrow('commit failed');
    expectDismissed(1);
    expect(rowOf(2).resolution).toBeNull();
    expect(statusOf(10)).toBe('conflict');

    failingTransaction = 0;
    await cleanupNegativeContradictions({ chunkSize: 1 });

    expectDismissed(2);
    expect(statusOf(10)).toBe('pending');
  });
});
