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
// The real gather loads the embedding model, which outran the 5s test timeout on CI. The
// route treats a failed gather as `unavailable`, and these tests are about the proposal.
mock.module('../../services/assistant/evidence/gather-decision-evidence', () => ({
  gatherDecisionEvidence: async () => {
    throw new Error('evidence off');
  },
  KNOWLEDGE_RECALL_LIMIT: 15,
  EVIDENCE_MAX_CHARS: { question: 6000, task_draft: 2000, status: 6000, coordination: 6000 },
  WITHHELD_PREFIX: '食い違いの相手を読めないため使わなかった知識: ',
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

  test('no id when the audit row could not be stored', async () => {
    nextId = null;
    const json = await draft();
    expect('proposalId' in json.draft).toBe(false);
  });
});
