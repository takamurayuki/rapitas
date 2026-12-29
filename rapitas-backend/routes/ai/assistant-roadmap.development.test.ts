/**
 * assistant-roadmap.development.test
 *
 * `POST /assistant/roadmap/draft` must hand each theme's `isDevelopment` to the
 * drafter, because the step criteria rules depend on it.
 */
import { describe, expect, test, mock } from 'bun:test';

let selected: Record<string, boolean> | undefined;
let world: { themes: { id: number; isDevelopment?: boolean }[] } | undefined;

mock.module('../../config/database', () => ({
  prisma: {
    category: { findMany: async () => [] },
    theme: {
      findMany: async (args: { select: Record<string, boolean> }) => {
        selected = args.select;
        return [{ id: 2, name: '成長', description: null, isDevelopment: false }];
      },
    },
    project: { findMany: async () => [] },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../services/assistant/roadmap-draft', () => ({
  draftRoadmap: async (_text: string, w: typeof world) => {
    world = w;
    return { goal: '目標', steps: [] };
  },
  MAX_ROADMAP_STEPS: 20,
  MAX_ROADMAP_QUESTIONS: 4,
  composeDescription: (s: string) => s,
}));
mock.module('../../services/assistant/roadmap-commit', () => ({
  commitRoadmap: async () => ({ themeId: 1, projectId: null, taskIds: [], failedAfter: null }),
}));
mock.module('../../services/assistant/action-log', () => ({
  recordAction: async () => 1,
  listRecentActions: async () => [],
}));

const { assistantRoadmapRoutes } = await import('./assistant-roadmap.routes');

describe('POST /assistant/roadmap/draft', () => {
  test('draftRoadmap に isDevelopment つきのテーマが届く', async () => {
    await assistantRoadmapRoutes.handle(
      new Request('http://localhost/assistant/roadmap/draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '世界のトップレベルのエンジニアになる' }),
      }),
    );
    expect(selected?.isDevelopment).toBe(true);
    expect(world?.themes[0]).toMatchObject({ id: 2, isDevelopment: false });
  });
});
