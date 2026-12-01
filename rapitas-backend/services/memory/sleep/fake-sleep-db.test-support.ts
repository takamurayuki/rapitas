/**
 * fake-sleep-db (test support)
 *
 * An in-memory stand-in for the Prisma models the knowledge-sleep stages use.
 * It evaluates the where clauses the stages send (equality, in, not, startsWith,
 * gt/gte/lt/lte, OR, NOT, null) so a dropped condition turns a test red instead
 * of silently matching. Transactions snapshot every table and restore on throw.
 */
import type { RunSleepTx, SleepDb } from './sleep-db';

export type Row = Record<string, unknown>;

function cmp(a: unknown, b: unknown): number {
  const av = a instanceof Date ? a.getTime() : (a as number | string);
  const bv = b instanceof Date ? b.getTime() : (b as number | string);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function matchField(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date || typeof cond !== 'object') return same(value, cond);
  const c = cond as Row;
  for (const [op, arg] of Object.entries(c)) {
    if (op === 'in' && !(arg as unknown[]).some((x) => same(value, x))) return false;
    if (op === 'notIn' && (arg as unknown[]).some((x) => same(value, x))) return false;
    if (op === 'not') {
      if (arg === null ? value === null || value === undefined : matchField(value, arg))
        return false;
    }
    if (op === 'startsWith' && !(typeof value === 'string' && value.startsWith(arg as string)))
      return false;
    if (op === 'contains' && !(typeof value === 'string' && value.includes(arg as string)))
      return false;
    if (value === null || value === undefined) {
      if (['gt', 'gte', 'lt', 'lte'].includes(op)) return false;
      continue;
    }
    if (op === 'gt' && !(cmp(value, arg) > 0)) return false;
    if (op === 'gte' && !(cmp(value, arg) >= 0)) return false;
    if (op === 'lt' && !(cmp(value, arg) < 0)) return false;
    if (op === 'lte' && !(cmp(value, arg) <= 0)) return false;
  }
  return true;
}

/**
 * Evaluate a Prisma-style where clause against one row.
 *
 * @param row - Row. / 行
 * @param where - Where clause. / 条件
 * @returns Whether the row matches. / 一致するか
 */
export function matchWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue;
    if (key === 'OR') {
      if (!(cond as Row[]).some((w) => matchWhere(row, w))) return false;
    } else if (key === 'AND') {
      if (!(cond as Row[]).every((w) => matchWhere(row, w))) return false;
    } else if (key === 'NOT') {
      const list = Array.isArray(cond) ? (cond as Row[]) : [cond as Row];
      if (list.some((w) => matchWhere(row, w))) return false;
    } else if (!matchField(row[key], cond)) return false;
  }
  return true;
}

function project(row: Row, select: Row | undefined): Row {
  if (!select) return { ...row };
  const out: Row = {};
  for (const [k, v] of Object.entries(select)) if (v) out[k] = row[k];
  return out;
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  if (!orderBy) return rows;
  const list = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Array<Record<string, string>>;
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [k, dir] = Object.entries(o)[0];
      const c = cmp(a[k], b[k]);
      if (c !== 0) return dir === 'desc' ? -c : c;
    }
    return 0;
  });
}

/** One in-memory table with the Prisma delegate methods the stages call. */
export class FakeTable {
  rows: Row[] = [];
  private nextId = 1;
  constructor(private readonly defaults: () => Row = () => ({})) {}

  insert(row: Row): Row {
    const id = typeof row.id === 'number' ? row.id : this.nextId;
    this.nextId = Math.max(this.nextId, id + 1);
    const full = { ...this.defaults(), ...row, id };
    this.rows.push(full);
    return full;
  }
  async findMany(args: { where?: Row; select?: Row; orderBy?: unknown; take?: number } = {}) {
    const hit = sortRows(
      this.rows.filter((r) => matchWhere(r, args.where)),
      args.orderBy,
    );
    return (args.take ? hit.slice(0, args.take) : hit).map((r) => project(r, args.select));
  }
  async findFirst(args: { where?: Row; select?: Row; orderBy?: unknown } = {}) {
    return (await this.findMany({ ...args, take: 1 }))[0] ?? null;
  }
  async findUnique(args: { where: Row; select?: Row }) {
    return this.findFirst(args);
  }
  async create(args: { data: Row }) {
    return { ...this.insert(args.data) };
  }
  async createMany(args: { data: Row[] }) {
    for (const d of args.data) this.insert(d);
    return { count: args.data.length };
  }
  async update(args: { where: Row; data: Row }) {
    const row = this.rows.find((r) => matchWhere(r, args.where));
    if (!row) throw new Error('fake: record to update not found');
    Object.assign(row, args.data);
    return { ...row };
  }
  async updateMany(args: { where?: Row; data: Row }) {
    const hit = this.rows.filter((r) => matchWhere(r, args.where));
    for (const r of hit) Object.assign(r, args.data);
    return { count: hit.length };
  }
  async count(args: { where?: Row } = {}) {
    return this.rows.filter((r) => matchWhere(r, args.where)).length;
  }
  snapshot(): { rows: Row[]; nextId: number } {
    return { rows: this.rows.map((r) => ({ ...r })), nextId: this.nextId };
  }
  restore(s: { rows: Row[]; nextId: number }): void {
    this.rows = s.rows;
    this.nextId = s.nextId;
  }
}

/** The fake models, by Prisma delegate name. */
export interface FakeSleepTables {
  knowledgeEntry: FakeTable;
  knowledgeReconsolidation: FakeTable;
  knowledgeContradiction: FakeTable;
  activityLog: FakeTable;
  timelineEvent: FakeTable;
  task: FakeTable;
  workflowTransition: FakeTable;
  taskDeliverableCompletion: FakeTable;
  theme: FakeTable;
}

/**
 * Build a fresh fake DB plus a transaction runner that rolls back on throw.
 *
 * @param now - createdAt default for inserted rows. / 既定の作成時刻
 * @returns Tables, the db/runTx to inject, and a transaction counter. / 偽のDB
 */
export function createFakeSleepDb(now: Date = new Date('2026-11-30T01:00:00Z')) {
  const created = () => ({ createdAt: now });
  const tables: FakeSleepTables = {
    knowledgeEntry: new FakeTable(() => ({
      createdAt: now,
      workspaceId: null,
      themeId: null,
      confidence: 1,
      decayScore: 1,
      forgettingStage: 'active',
      validationStatus: 'pending',
      validationMethod: null,
      validatedAt: null,
      pinnedUntil: null,
      category: 'general',
      tags: '[]',
      content: '',
      contentHash: 'h',
    })),
    knowledgeReconsolidation: new FakeTable(created),
    knowledgeContradiction: new FakeTable(() => ({ ...created(), resolution: null })),
    activityLog: new FakeTable(created),
    timelineEvent: new FakeTable(created),
    task: new FakeTable(() => ({ completedAt: null })),
    workflowTransition: new FakeTable(() => ({ ...created(), metadata: '{}' })),
    taskDeliverableCompletion: new FakeTable(),
    theme: new FakeTable(() => ({ defaultBranch: 'develop', workingDirectory: null })),
  };
  let transactions = 0;
  const runTx: RunSleepTx = async (fn) => {
    transactions++;
    const snaps = Object.entries(tables).map(([k, t]) => [k, (t as FakeTable).snapshot()] as const);
    try {
      return await fn(tables as unknown as Parameters<typeof fn>[0]);
    } catch (err) {
      for (const [k, s] of snaps) tables[k as keyof FakeSleepTables].restore(s);
      throw err;
    }
  };
  return {
    tables,
    db: tables as unknown as SleepDb,
    runTx,
    transactions: () => transactions,
  };
}
