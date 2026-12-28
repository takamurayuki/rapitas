/**
 * assistant-roadmap.proposal.test
 *
 * The roadmap card's proposal is stored with the draft row and handed back as
 * `draft.proposalId`; the commit stores the steps it was sent (task 1806).
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

let audited: Record<string, unknown>[] = [];
let nextId: number | null = 41;

mock.module('../../config/database', () => ({
  prisma: {
    category: { findMany: async () => [] },
    theme: { findMany: async () => [] },
    project: { findMany: async () => [] },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../services/assistant/roadmap-draft', () => ({
  draftRoadmap: async () => ({
    goal: '目標',
    steps: [
      { title: '一歩', description: '', acceptanceCriteria: ['X'], userAcceptanceChecks: ['Y'] },
    ],
  }),
  MAX_ROADMAP_STEPS: 20,
  MAX_ROADMAP_QUESTIONS: 4,
  composeDescription: (s: string) => s,
}));
mock.module('../../services/assistant/roadmap-commit', () => ({
  commitRoadmap: async () => ({ themeId: 1, projectId: null, taskIds: [10], failedAfter: null }),
}));
mock.module('../../services/assistant/action-log', () => ({
  recordAction: async (row: Record<string, unknown>) => {
    audited.push(row);
    return nextId;
  },
  listRecentActions: async () => [],
}));

const { assistantRoadmapRoutes } = await import('./assistant-roadmap.routes');

const post = async (path: string, body: unknown) => {
  const res = await assistantRoadmapRoutes.handle(
    new Request(`http://localhost/assistant/roadmap/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return (await res.json()) as Record<string, any>;
};

beforeEach(() => {
  audited = [];
  nextId = 41;
});

describe('roadmap draft', () => {
  test('stores what the card shows and returns the row id', async () => {
    const json = await post('draft', { text: '目標' });
    expect(json.draft.proposalId).toBe(41);
    expect(audited[0].capabilityId).toBe('roadmap.draft');
    expect(audited[0].result).toMatchObject({
      proposal: { steps: [{ title: '一歩', criteria: ['X', 'Y'] }] },
    });
  });

  test('no id when the audit row could not be stored', async () => {
    nextId = null;
    const json = await post('draft', { text: '目標' });
    expect('proposalId' in json.draft).toBe(false);
  });
});

describe('roadmap commit', () => {
  test('keeps the steps it was sent for the comparison', async () => {
    await post('commit', {
      confirmed: true,
      goal: '目標',
      themeChoice: { kind: 'none' },
      projectChoice: { kind: 'none' },
      steps: [{ title: '一歩', description: '', acceptanceCriteria: ['X'] }],
    });
    const row = audited.find((r) => r.capabilityId === 'roadmap.commit');
    expect(row?.args).toMatchObject({ sentSteps: [{ title: '一歩', criteria: ['X'] }] });
  });
});
