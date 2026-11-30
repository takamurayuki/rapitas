/**
 * task-crud-route-list.test
 *
 * Pins the public method/path list of the task CRUD router, in registration order.
 * Response behavior is covered by the other task route tests, not here.
 */
import { describe, test, expect, mock } from 'bun:test';

const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
};

mock.module('../../../config/database', () => ({
  prisma: {},
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => silentLogger,
  logger: { ...silentLogger, child: () => silentLogger },
}));

const { tasksRoutes } = await import('../../../routes/tasks/tasks');

const EXPECTED_ROUTES = [
  'GET /tasks/test',
  'GET /tasks/:id/terminal-context',
  'GET /tasks/statistics',
  'GET /tasks/',
  'GET /tasks/:id',
  'POST /tasks/',
  'PATCH /tasks/:id',
  'POST /tasks/:id/retry',
  'DELETE /tasks/:id',
  'POST /tasks/:id/cleanup-duplicates',
  'POST /tasks/cleanup-completed',
  'POST /tasks/cleanup-all-duplicates',
  'DELETE /tasks/:id/subtasks',
  'POST /tasks/:id/subtasks/delete-selected',
];

const listRoutes = () => tasksRoutes.routes.map((r) => `${r.method} ${r.path}`);

describe('task CRUD route list', () => {
  test('exposes the 14 method/path pairs in registration order', () => {
    expect(listRoutes()).toEqual(EXPECTED_ROUTES);
  });

  test('registers no method/path pair twice', () => {
    const routes = listRoutes();
    expect(new Set(routes).size).toBe(routes.length);
  });
});
