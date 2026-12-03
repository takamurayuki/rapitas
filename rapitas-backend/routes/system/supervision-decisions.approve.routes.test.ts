/**
 * supervision-decisions.approve.routes.test
 *
 * Task 1742: approving a protected-path PR is a person's action. Only a request
 * marked `X-Rapitas-Source: ui` reaches the approval; the approval itself is
 * injected, so nothing here touches a database or GitHub.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ApproveResult } from '../../services/supervision/decision-inbox-pr-approve';

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));
// NOTE: every runtime export mirrored — bun's mock.module replaces the whole module.
mock.module('../../services/supervision/decision-inbox-service', () => ({
  ghPrStateFetcher: async () => ({}),
  getDecisionList: async () => ({ items: [], counts: {} }),
  runDecisionInboxSync: async () => ({ excluded: [], released: [] }),
  syncDecisionInbox: async () => ({ excluded: [], released: [] }),
  requestDecisionInboxReconcile: () => undefined,
  requestDecisionInboxReconcileOn: () => undefined,
  listInboxHeldTaskIds: async () => [],
  startDecisionInboxScheduler: () => undefined,
  stopDecisionInboxScheduler: () => undefined,
}));

/** The production approver, as the mounted route loads it. */
const production = mock(async (_input: unknown): Promise<ApproveResult> => ({ ok: true }));
mock.module('../../services/supervision/decision-inbox-pr-approve', () => ({
  approveProtectedPr: production,
}));

const { createSupervisionDecisionsRoutes, supervisionDecisionsRoutes } =
  await import('./supervision-decisions.routes');

let result: ApproveResult = { ok: true };
const approve = mock(async (_input: unknown) => result);
const app = createSupervisionDecisionsRoutes(
  async () => ({
    items: [],
    counts: { protectedPathPr: 0, specDecision: 0, securitySpec: 0, budgetHalt: 0 },
  }),
  approve,
);
const body = { taskId: 1, prNumber: 9, repository: 'o/r', headSha: 'h1' };
const post = (source: string | null, payload: unknown = body) =>
  app.handle(
    new Request('http://localhost/supervision/decisions/protected-pr/approve', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(source !== null && { 'X-Rapitas-Source': source }),
      },
      body: JSON.stringify(payload),
    }),
  );

beforeEach(() => {
  result = { ok: true };
  approve.mockClear();
});

describe('POST /supervision/decisions/protected-pr/approve', () => {
  test('a person’s UI action reaches the approval with the four fields', async () => {
    const res = await post('ui');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(approve.mock.calls).toEqual([[body]]);
  });

  test.each([null, '', 'operator', 'agent', 'UI', 'constructor', '__proto__', 'ui, ui'])(
    'source %p is refused with 403 and nothing is approved',
    async (source) => {
      const res = await post(source);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { success: boolean }).success).toBe(false);
      expect(approve).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['not_candidate', 404],
    ['lookup_failed', 502],
    ['not_open', 409],
    ['no_protected_path', 409],
    ['head_changed', 409],
    ['changes_requested', 409],
  ] as const)('%s answers %i with the reason', async (reason, status) => {
    result = { ok: false, reason };
    const res = await post('ui');
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ success: false, reason });
  });

  test.each([
    {},
    { ...body, headSha: '' },
    { ...body, repository: '' },
    { ...body, prNumber: 0 },
    { ...body, taskId: 1.5 },
  ])('an incomplete or invalid body never reaches the approval: %p', async (payload) => {
    const res = await post('ui', payload);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(approve).not.toHaveBeenCalled();
  });
});

describe('the registered route', () => {
  test('hands a UI approval to the production approver, and refuses before it otherwise', async () => {
    const send = (source: string) =>
      supervisionDecisionsRoutes.handle(
        new Request('http://localhost/supervision/decisions/protected-pr/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'X-Rapitas-Source': source },
          body: JSON.stringify(body),
        }),
      );
    expect((await send('agent')).status).toBe(403);
    expect(production).not.toHaveBeenCalled();
    expect((await send('ui')).status).toBe(200);
    expect(production.mock.calls).toEqual([[body]]);
  });
});
