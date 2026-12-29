/**
 * theme-goal-writers.routes.test
 *
 * Routes that file a themed task without POST /tasks (template apply, task from
 * a GitHub issue, batch) must give it the theme's goal (task 2225). Theme 1 of
 * the fake database has goal 5.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

type Row = Record<string, unknown>;
const THEME = 1;
const GOAL = 5;
let created: Row[] = [];

const prisma = {
  theme: { findUnique: async () => ({ id: THEME, projectId: GOAL }) },
  project: { findUnique: async () => ({ id: GOAL }) },
  task: {
    findUnique: async () => created[0] ?? null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: 100 + created.length, ...data };
      created.push(row);
      return row;
    },
  },
  taskTemplate: {
    findUnique: async () => ({ id: 1, name: 'tpl', templateData: '{}' }),
    update: async () => ({}),
  },
  gitHubIssue: {
    findUnique: async () => ({ id: 2, title: 'i', body: 'b', integration: {} }),
    update: async () => ({}),
  },
};

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({
  prisma,
  getProjectRoot: () => process.cwd(),
  createLogger: silent,
  logger: silent(),
}));
mock.module('../../config/logger', () => ({ createLogger: silent, logger: silent() }));

const { errorHandler } = await import('../../middleware/error-handler');
const { templatesRoutes } = await import('../../routes/organization/templates');
const { issueRoutes } = await import('../../routes/social/github/issues');
const { batchRoutesV2 } = await import('../../routes/tasks/batch-v2');

const app = new Elysia().use(errorHandler).use(templatesRoutes).use(issueRoutes).use(batchRoutesV2);

async function post(path: string, body: Row) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  expect(res.status).toBe(200);
}

beforeEach(() => {
  created = [];
});

describe('themed tasks filed by routes', () => {
  test('template apply takes the theme goal', async () => {
    await post('/templates/1/apply', { themeId: THEME });
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });

  test('create-task from issue takes the theme goal', async () => {
    await post('/issues/2/create-task', { themeId: THEME });
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });

  test('batch POST /tasks takes the theme goal', async () => {
    await post('/batch/v2', {
      requests: [
        { id: 'a', method: 'POST', path: '/tasks', params: { title: 'b', themeId: THEME } },
      ],
    });
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });
});
