/**
 * assistant-intake.proposal.test
 *
 * The task card's proposal is stored with the `task.draft` row and handed back as
 * `draft.proposalId` (task 1806).
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';
import { aiClientStub } from '../../tests/helpers/ai-client-stub';

let audited: Record<string, unknown>[] = [];
let nextId: number | null = 7;

const empty = new Proxy(
  {},
  {
    get: () =>
      new Proxy(
        {},
        { get: (_t, method: string) => async () => (method === 'findMany' ? [] : null) },
      ),
  },
);
mock.module('../../config/database', () => ({
  prisma: empty,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../utils/ai-client', () =>
  aiClientStub({
    sendAIMessage: async () => {
      throw new Error('model off');
    },
  }),
);
// Only the layers under the real evidence gather are replaced: hybrid recall loads the
// embedding model (it outran the 5s test timeout on CI) and the facet index writes a DB file.
mock.module('../../services/memory/recall/hybrid-search', () => ({
  searchKnowledgeHybrid: async () => [],
}));
// facet-index re-exports facet-derive, so the replacement has to carry those exports too.
const facetDerive = await import('../../services/memory/recall/facet-derive');
mock.module('../../services/memory/recall/facet-index', () => ({
  ...facetDerive,
  openFacetDb: () => ({}),
  openReadOnlyFacetDb: () => null,
  getFacetDb: () => ({}),
  writeFacets: () => {},
  indexedIdSet: () => new Set<number>(),
  indexPendingFacets: async () => 0,
  resolveCandidates: () => ({ candidateIds: null, matchedTypes: new Map<number, number>() }),
}));
mock.module('../../services/assistant/action-log', () => ({
  recordAction: async (row: Record<string, unknown>) => {
    audited.push(row);
    return nextId;
  },
  listRecentActions: async () => [],
}));

const { assistantIntakeRoutes } = await import('./assistant-intake.routes');

const draft = async () => {
  const res = await assistantIntakeRoutes.handle(
    new Request('http://localhost/assistant/task-draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'アバターを直す' }),
    }),
  );
  return (await res.json()) as Record<string, any>;
};

beforeEach(() => {
  audited = [];
  nextId = 7;
});

describe('task draft', () => {
  test('stores the shown proposal and returns the row id', async () => {
    const json = await draft();
    expect(json.draft.proposalId).toBe(7);
    const stored = (audited[0].result as { proposal: Record<string, unknown> }).proposal;
    expect(stored.title).toBe(json.draft.title);
    expect(stored.acceptanceCriteria).toEqual(json.draft.acceptanceCriteria);
  });

  test('reports no evidence when the real gather finds nothing', async () => {
    const json = await draft();
    expect(json.draft.evidence.status).toBe('none');
  });

  test('no id when the audit row could not be stored', async () => {
    nextId = null;
    const json = await draft();
    expect('proposalId' in json.draft).toBe(false);
  });
});
