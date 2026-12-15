/**
 * blocked-write-fake-db
 *
 * In-memory `task` / `workflowTransition` client with real transaction rollback, so blocked-write
 * path tests run the real aggregate writer and count the rows it leaves. Not a general Prisma fake.
 */

export type FakeRow = Record<string, unknown>;

export interface FakeBlockedWriteOptions {
  /** Task rows to start with (each needs an `id`). / 初期のタスク */
  tasks?: FakeRow[];
  /** Transition rows already on record. / 既存の遷移行 */
  rows?: FakeRow[];
}

/** Revision well in the past so rows written by a test are never older than the task. */
const BASE_REVISION = new Date(Date.now() - 60_000);

function sameValue(have: unknown, want: unknown): boolean {
  if (want instanceof Date) return have instanceof Date && have.getTime() === want.getTime();
  return have === want;
}

function matches(row: FakeRow, where: FakeRow): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return (want as FakeRow[]).some((w) => matches(row, w));
    if (key === 'NOT') return !matches(row, want as FakeRow);
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      const op = want as { in?: unknown[]; not?: unknown; gt?: Date; gte?: Date };
      if (op.in) return op.in.includes(row[key]);
      if ('not' in op) return !sameValue(row[key], op.not);
      if (op.gt) return (row[key] as Date) > op.gt;
      if (op.gte) return (row[key] as Date) >= op.gte;
      return true;
    }
    return sameValue(row[key], want);
  });
}

/**
 * Build a fake client plus the state it holds and the failure switches.
 *
 * @param options - Initial tasks and rows / 初期状態
 * @returns The client, its state and failure injection / クライアント・状態・障害注入
 */
export function createBlockedWriteFakeDb(options: FakeBlockedWriteOptions = {}) {
  let nextId = 1000;
  const state = {
    tasks: (options.tasks ?? []).map((t) => ({
      status: 'in-progress',
      workflowStatus: 'in_progress',
      updatedAt: BASE_REVISION,
      ...t,
    })) as FakeRow[],
    rows: (options.rows ?? []).map((r) => ({
      id: nextId++,
      createdAt: new Date(),
      ...r,
    })) as FakeRow[],
  };
  const fail = {
    /** Number of upcoming task writes to reject. / 失敗させる回数 */
    taskUpdate: 0,
    /** Number of upcoming transition inserts to reject. / 失敗させる回数 */
    transitionCreate: 0,
  };

  const take = (key: keyof typeof fail) => {
    if (fail[key] <= 0) return;
    fail[key] -= 1;
    throw new Error(`injected ${key} failure`);
  };

  const sorted = (where: FakeRow) =>
    state.rows
      .filter((r) => matches(r, where))
      .sort(
        (a, b) =>
          (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime() ||
          (b.id as number) - (a.id as number),
      );

  const task = {
    findUnique: async ({ where }: { where: FakeRow }) => {
      const found = state.tasks.find((t) => t.id === where.id);
      return found ? { ...found } : null;
    },
    update: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
      take('taskUpdate');
      const found = state.tasks.find((t) => matches(t, where));
      if (!found) {
        throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      }
      Object.assign(found, data);
      return { ...found };
    },
    updateMany: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
      take('taskUpdate');
      const found = state.tasks.filter((t) => matches(t, where));
      found.forEach((t) => Object.assign(t, data));
      return { count: found.length };
    },
  };

  const workflowTransition = {
    findFirst: async ({ where }: { where: FakeRow }) => {
      const hit = sorted(where)[0];
      return hit ? { ...hit } : null;
    },
    findMany: async ({ where }: { where: FakeRow }) => sorted(where).map((r) => ({ ...r })),
    count: async ({ where }: { where: FakeRow }) => sorted(where).length,
    create: async ({ data }: { data: FakeRow }) => {
      take('transitionCreate');
      const row = { id: nextId++, createdAt: new Date(), ...data };
      state.rows.push(row);
      return { ...row };
    },
    update: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
      const found = state.rows.find((r) => r.id === where.id);
      if (!found) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      Object.assign(found, data);
      return { ...found };
    },
  };

  const $transaction = async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    const snapshot = {
      tasks: state.tasks.map((t) => ({ ...t })),
      rows: state.rows.map((r) => ({ ...r })),
    };
    try {
      return await fn(db);
    } catch (err) {
      state.tasks = snapshot.tasks;
      state.rows = snapshot.rows;
      throw err;
    }
  };

  const db = { task, workflowTransition, $transaction };

  /** Rows that mark a hold (`metadata.taskStatusTo === 'blocked'`). */
  const holdRows = () => state.rows.filter((r) => metadataOf(r).taskStatusTo === 'blocked');
  const rowsWithCause = (cause: string) => state.rows.filter((r) => r.cause === cause);

  return { db, state, fail, holdRows, rowsWithCause };
}

/**
 * Parsed metadata of a transition row; anything unreadable is an empty object.
 *
 * @param row - Transition row / 遷移行
 * @returns Metadata object / メタデータ
 */
export function metadataOf(row: FakeRow | undefined): FakeRow {
  if (!row || typeof row.metadata !== 'string') return {};
  return JSON.parse(row.metadata) as FakeRow;
}

/**
 * A client for `mock.module` that always reads the current fake, so a test can rebuild the fake
 * per case while the mocked module keeps one reference.
 *
 * @param get - Returns the current fake client / 現在の偽クライアント
 * @returns Forwarding client / 転送するクライアント
 */
export function liveFakeDb(get: () => ReturnType<typeof createBlockedWriteFakeDb>['db']) {
  return {
    get task() {
      return get().task;
    },
    get workflowTransition() {
      return get().workflowTransition;
    },
    $transaction: <T>(fn: (tx: unknown) => Promise<T>) => get().$transaction(fn),
  };
}
