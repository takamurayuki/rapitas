/**
 * viewpoint-fake.fixture
 *
 * In-memory timeline (shared with the self-verify miss tests) plus a fake
 * `prisma.workflowTransition` / `promptEvolution`, installed with mock.module.
 * Import it before the module under test. Contains no tests.
 */
import { mock } from 'bun:test';
import {
  fakeClock,
  fakeEvents,
  resetFakeTimeline,
} from '../../../workflow/self-verify-miss/timeline-fake.fixture';

/** One fake WorkflowTransition row. */
export interface FakeTransition {
  id: number;
  taskId: number;
  cause: string;
  metadata: string | null;
  createdAt: Date;
}

/** One fake PromptEvolution row. */
export interface FakeEvolution {
  id: number;
  basePromptKey: string | null;
  category: string;
  reason: string | null;
  afterPrompt: string;
  status: string;
  createdAt: Date;
}

export const transitions: FakeTransition[] = [];
export const evolutions: FakeEvolution[] = [];
/** Set to make the transition read fail. */
export const fakeFailure = { transitions: false };

type Where = {
  cause?: { in: string[] };
  createdAt?: { gte?: Date };
  basePromptKey?: string;
  status?: string;
};

const prisma = {
  workflowTransition: {
    // No screen mock was chosen in these suites.
    findFirst: async () => null,
    findMany: async ({ where }: { where?: Where } = {}) => {
      if (fakeFailure.transitions) throw new Error('db down');
      return transitions.filter(
        (t) =>
          (!where?.cause?.in || where.cause.in.includes(t.cause)) &&
          (!where?.createdAt?.gte || t.createdAt >= where.createdAt.gte),
      );
    },
  },
  promptEvolution: {
    findMany: async ({ where }: { where?: Where } = {}) =>
      evolutions
        .filter((e) => !where?.basePromptKey || e.basePromptKey === where.basePromptKey)
        .filter((e) => !where?.status || e.status === where.status)
        .sort((a, b) => b.id - a.id),
    create: async ({ data }: { data: Omit<FakeEvolution, 'id' | 'createdAt'> }) => {
      const row = { ...data, id: evolutions.length + 1, createdAt: new Date(fakeClock.now) };
      evolutions.push(row);
      return row;
    },
  },
};

mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));

/** Forget every row and event. */
export function resetViewpointFakes(): void {
  resetFakeTimeline();
  transitions.length = 0;
  evolutions.length = 0;
  fakeFailure.transitions = false;
}

/**
 * Seed one transition row.
 *
 * @param taskId - Task / タスク
 * @param cause - Transition cause / 原因
 * @param metadata - Metadata object, or a raw string / メタデータ
 * @param at - Time of the row / 時刻
 */
export function seedTransition(
  taskId: number,
  cause: string,
  metadata: Record<string, unknown> | string,
  at: Date = fakeClock.now,
): void {
  transitions.push({
    id: transitions.length + 1,
    taskId,
    cause,
    metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata),
    createdAt: at,
  });
}

export { fakeClock, fakeEvents };
