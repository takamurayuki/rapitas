/**
 * prompt-evolution-worker.test-support
 *
 * The fake PromptEvolution table, logger and AI client shared by the
 * prompt-evolution-worker tests. Import it before the module under test.
 * Contains no tests.
 */
import { mock } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));

const DEFAULT_ADDENDUM = '- 提出前にlintを実行する\n- 型チェックを通す';
/** What the fake AI answers next; tests replace `ai.response`. */
export const ai = { response: DEFAULT_ADDENDUM };
export const sendAIMessage = mock(() => Promise.resolve({ content: ai.response }));
mock.module('../../utils/ai-client', () => ({ sendAIMessage }));

export interface EvoRow {
  id: number;
  basePromptKey: string | null;
  category: string;
  reason: string | null;
  evidenceJson: string | null;
  afterPrompt: string;
  improvement: string | null;
  status: string;
  createdAt: Date;
}

/** The fake PromptEvolution table; tests replace `db.rows`. */
export const db: { rows: EvoRow[] } = { rows: [] };
export const transitionFindMany = mock(async () => [] as Array<{ cause: string | null }>);
export const taskComplexityScores = new Map<number, { complexityScore: number | null }>();

type StatusWhere = string | { in: string[] } | undefined;
const statusMatches = (status: string, where: StatusWhere): boolean =>
  !where || (typeof where === 'string' ? status === where : where.in.includes(status));

mock.module('../../config/database', () => ({
  // NOTE: also re-exported by config/index.ts (`export { ensureDatabaseConnection }
  // from './database'`); bun's mock.module intercepts by resolved file identity,
  // so any importer reaching config/index.ts (duration-prediction-service.ts's
  // `from '../../../config'`, pulled in transitively via prompt-band-evidence.ts)
  // needs this export present or the re-export throws at module-load time.
  ensureDatabaseConnection: async () => {},
  prisma: {
    promptEvolution: {
      findMany: mock((args: { where?: { status?: StatusWhere }; take?: number }) => {
        const filtered = db.rows.filter((r) => statusMatches(r.status, args?.where?.status));
        return Promise.resolve(args?.take ? filtered.slice(0, args.take) : filtered);
      }),
      findFirst: mock((args: { where: { basePromptKey?: string; status?: StatusWhere } }) =>
        Promise.resolve(
          db.rows
            .filter(
              (r) =>
                (!args.where.basePromptKey || r.basePromptKey === args.where.basePromptKey) &&
                statusMatches(r.status, args.where.status),
            )
            .sort((a, b) => b.id - a.id)[0] ?? null,
        ),
      ),
      findUnique: mock((args: { where: { id: number } }) =>
        Promise.resolve(db.rows.find((r) => r.id === args.where.id) ?? null),
      ),
      update: mock((args: { where: { id: number }; data: Partial<EvoRow> }) => {
        const row = db.rows.find((r) => r.id === args.where.id);
        if (row) Object.assign(row, args.data);
        return Promise.resolve(row);
      }),
      updateMany: mock(
        (args: {
          where: { basePromptKey?: string; status?: StatusWhere };
          data: Partial<EvoRow>;
        }) => {
          let count = 0;
          for (const r of db.rows) {
            if (
              (!args.where.basePromptKey || r.basePromptKey === args.where.basePromptKey) &&
              statusMatches(r.status, args.where.status)
            ) {
              Object.assign(r, args.data);
              count++;
            }
          }
          return Promise.resolve({ count });
        },
      ),
    },
    workflowTransition: { findMany: transitionFindMany },
    task: {
      findUnique: mock((args: { where: { id: number } }) =>
        Promise.resolve(taskComplexityScores.get(args.where.id) ?? null),
      ),
    },
  },
}));

/** A pending candidate for one role. */
export function pendingRow(id: number, role: string): EvoRow {
  return {
    id,
    basePromptKey: `workflow_role_${role}`,
    category: '',
    reason: `success_rate 55% < 70% threshold`,
    evidenceJson: '{"total":20,"success":11}',
    afterPrompt: '',
    improvement: null,
    status: 'pending',
    createdAt: new Date('2026-07-01T00:00:00Z'),
  };
}

/** Restore the table and mocks to their defaults. */
export function resetSupport(): void {
  db.rows = [];
  ai.response = DEFAULT_ADDENDUM;
  sendAIMessage.mockClear();
  transitionFindMany.mockClear();
  transitionFindMany.mockResolvedValue([]);
  taskComplexityScores.clear();
}
