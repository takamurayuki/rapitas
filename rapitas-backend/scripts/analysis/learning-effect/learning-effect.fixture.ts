/**
 * learning-effect.fixture
 *
 * Fake GET responses shared by the learning-effect fetch and report tests.
 */
import type { FetchLike } from './fetch';

export const BASE = 'http://backend.test';
export const AS_OF = new Date('2026-12-05T00:00:00Z');

const task = (id: number, subtasks: unknown[] = []) => ({
  id,
  status: 'done',
  completedAt: '2026-11-20T00:00:00Z',
  subtasks,
});

const transitions = (taskId: number, rows: unknown[]) => ({
  success: true,
  taskId,
  count: rows.length,
  transitions: rows,
});

const rejection = (id: number, taskId: number) => ({
  id,
  taskId,
  cause: 'ci_repair',
  metadata: { failedChecks: ['Lint Code'] },
  createdAt: '2026-11-30T00:00:00Z',
});

/** A knowledge row of the fake backend. */
export const knowledge = (id: number, sourceType: string, sourceId: string, createdAt: string) => ({
  id,
  sourceType,
  sourceId,
  sourceRef: null,
  createdAt,
  forgettingStage: 'active',
  title: `k${id}`,
});

/** A knowledge list response. */
export const page = (entries: unknown[], total = entries.length) => ({ entries, total });

const SUPERVISOR = knowledge(
  11,
  'supervisor_lesson',
  'supervisor_lesson:freeze-scope-of-sprawling-tasks',
  '2026-10-20T00:00:00Z',
);
const PLAYBOOK = knowledge(12, 'playbook', 'task_1', '2026-10-01T00:00:00Z');
const RECENT = knowledge(13, 'task_pattern', 'task_2', '2026-12-05T01:00:00Z');
const OLD = [14, 15].map((id) =>
  knowledge(id, 'task_pattern', `task_${id}`, '2026-09-01T00:00:00Z'),
);

/**
 * Responses of a backend holding task 1 → child 2 → grandchild 3.
 *
 * @returns Path-and-query to body / パスごとの応答
 */
export function fixtureRoutes(): Record<string, unknown> {
  return {
    '/tasks': [task(1, [task(2)])],
    '/tasks/2': task(2, [task(3)]),
    '/tasks/3': task(3),
    '/workflow/tasks/1/transitions': transitions(1, [rejection(101, 1)]),
    '/workflow/tasks/2/transitions': transitions(2, []),
    '/workflow/tasks/3/transitions': transitions(3, [rejection(102, 3)]),
    '/knowledge?sortBy=createdAt&sortOrder=desc&page=1&limit=100': page([
      RECENT,
      SUPERVISOR,
      PLAYBOOK,
      ...OLD,
    ]),
    '/knowledge?sourceType=supervisor_lesson&page=1&limit=100': page([SUPERVISOR]),
    '/knowledge?sourceType=playbook&page=1&limit=100': page([PLAYBOOK]),
  };
}

/**
 * A GET stub answering from `routes`; unknown paths are HTTP 404.
 *
 * @param routes - Path-and-query to body / パスごとの応答
 * @returns The stub / 偽の fetch
 */
export function fakeFetch(routes: Record<string, unknown>): FetchLike {
  return async (url) => {
    const key = url.replace(BASE, '').replace('http://127.0.0.1:3001', '');
    const found = key in routes;
    return { ok: found, status: found ? 200 : 404, json: async () => routes[key] };
  };
}
