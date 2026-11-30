/**
 * evidence.test-support
 *
 * In-memory stand-in for the prisma models the evidence gathering reads. It
 * honours the `where` shapes those queries use (`in`, `not`, `lt`, `gte`,
 * `OR`, equality) and `orderBy: { createdAt: 'desc' }` / `take`, so a test
 * fails if a query forgets a filter (e.g. asOf). Test-only.
 */

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** 回答入口が受け付ける選択肢付きの質問を作る。 */
export function questionFixture(summary: string): string {
  const block = {
    kind: 'execution_continuation',
    questions: [
      {
        id: 'Q1',
        summary,
        options: [
          { key: 'A', label: '採用' },
          { key: 'B', label: '保留' },
        ],
        recommended: 'A',
        recommendedReason: '運用記録を確認する',
      },
    ],
  };
  return [
    '# 質問',
    summary,
    '\x60\x60\x60json:options',
    JSON.stringify(block),
    '\x60\x60\x60',
  ].join('\n');
}

function matchValue(v: unknown, cond: unknown): boolean {
  if (cond === null || typeof cond !== 'object' || cond instanceof Date) {
    return cond instanceof Date ? v instanceof Date && v.getTime() === cond.getTime() : v === cond;
  }
  const c = cond as Record<string, unknown>;
  if ('in' in c && !(c.in as unknown[]).includes(v)) return false;
  if ('notIn' in c && (c.notIn as unknown[]).includes(v)) return false;
  if ('not' in c && v === c.not) return false;
  if ('lt' in c && !((v as Date).getTime() < (c.lt as Date).getTime())) return false;
  if ('gte' in c && !((v as Date).getTime() >= (c.gte as Date).getTime())) return false;
  if ('gt' in c && !(v instanceof Date && v.getTime() > (c.gt as Date).getTime())) return false;
  return true;
}

/**
 * Whether a row satisfies a prisma-style where.
 *
 * @param row - Row. / 行
 * @param where - Where clause. / 条件
 * @returns Match. / 一致
 */
export function matchWhere(row: Row, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(cond as Where[]).some((w) => matchWhere(row, w))) return false;
      continue;
    }
    if (!matchValue(row[key], cond)) return false;
  }
  return true;
}

/** A fake model with findMany honouring where / orderBy createdAt desc / take. */
export function fakeModel(rows: Row[], calls?: unknown[]) {
  return {
    findMany: async (args: { where?: Where; orderBy?: Row; take?: number } = {}) => {
      calls?.push(args);
      let out = rows.filter((r) => matchWhere(r, args.where));
      if (args.orderBy && (args.orderBy as Row).createdAt === 'desc') {
        out = [...out].sort(
          (a, b) => (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
        );
      }
      return (typeof args.take === 'number' ? out.slice(0, args.take) : out).map((row) => ({
        ...row,
      }));
    },
  };
}

/** Throwing model (source failure injection). */
export function failingModel() {
  return {
    findMany: async () => {
      throw new Error('db down');
    },
  };
}

/** Default KB row. */
export function kbRow(id: number, over: Row = {}): Row {
  return {
    id,
    title: `知識${id}`,
    content: `本文${id}`,
    sourceType: 'task_pattern',
    sourceRef: null,
    validationStatus: 'pending',
    entryVersion: 1,
    expiresAt: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-10T00:00:00Z'),
    ...over,
  };
}
