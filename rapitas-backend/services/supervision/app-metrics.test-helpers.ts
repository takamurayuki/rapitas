/**
 * app-metrics.test-helpers
 *
 * An in-memory stand-in for the eight Prisma models the app metrics read. It
 * evaluates the `where` operators those reads use and throws on any other, so a
 * filter the fake cannot honour never passes silently.
 */
import type { AppMetricsDb } from './app-metrics-shared';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;

/** Rows per model; a missing model is an empty table. */
export interface FakeTables {
  milestone?: Row[];
  task?: Row[];
  pomodoroSession?: Row[];
  goalStudyResult?: Row[];
  assistantAction?: Row[];
  workflowTransition?: Row[];
  userBehavior?: Row[];
  deletedTask?: Row[];
}

const MODELS: (keyof FakeTables)[] = [
  'deletedTask',
  'milestone',
  'task',
  'pomodoroSession',
  'goalStudyResult',
  'assistantAction',
  'workflowTransition',
  'userBehavior',
];

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object') return value === condition;
  return Object.entries(condition).every(([operator, expected]) => {
    if (operator === 'in') return (expected as unknown[]).includes(value);
    if (operator === 'not' && expected === null) return value !== null && value !== undefined;
    if (operator === 'gte') return value instanceof Date && value >= (expected as Date);
    if (operator === 'lt') return value instanceof Date && value < (expected as Date);
    throw new Error(`fake db: unsupported operator ${operator}`);
  });
}

/**
 * Build the fake client.
 *
 * @param tables - Rows per model / 表ごとの行
 * @returns A client the metrics can read / 指標が読めるクライアント
 */
export function fakeDb(tables: FakeTables): AppMetricsDb {
  const client = Object.fromEntries(
    MODELS.map((model) => [
      model,
      {
        findMany: async ({ where }: { where: Where }) =>
          (tables[model] ?? []).filter((row) =>
            Object.entries(where).every(([key, cond]) => matchesCondition(row[key], cond)),
          ),
      },
    ]),
  );
  return client as unknown as AppMetricsDb;
}

/** A Japan-time instant written as `MM-DD` (year 2026) with an optional time. */
export const jst = (day: string, time = '12:00:00.000'): Date =>
  new Date(`2026-${day}T${time}+09:00`);

/** A finished task of goal 1 (or of no goal when `projectId` is null). */
export const doneTask = (id: number, completedAt: Date, projectId: number | null = 1): Row => ({
  id,
  projectId,
  completedAt,
  createdAt: jst('01-01'),
  title: `task ${id}`,
  status: 'done',
});

/** A milestone of goal 1. */
export const milestone = (
  dueDate: Date | null,
  reachedAt: Date | null = null,
  evidence: string | null = null,
): Row => ({ projectId: 1, dueDate, reachedAt, evidence });

/** An answer record row as `answer-record-store` writes it. */
export const answerRow = (
  answeredBy: string,
  answeredAt: Date,
  pauseTransitionId: number | null = null,
): Row => ({
  capabilityId: 'supervision.answer-record',
  createdAt: answeredAt,
  resultJson: JSON.stringify({
    answeredBy,
    answeredAt: answeredAt.toISOString(),
    pauseTransitionId,
  }),
});
