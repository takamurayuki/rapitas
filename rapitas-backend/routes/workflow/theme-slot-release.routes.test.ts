/**
 * theme-slot-release.routes tests
 *
 * POST /workflow/tasks/:taskId/release-theme-slot (task 1600) lets an operator
 * free the theme slot of a task that cannot progress, without ending the task.
 * It is a human decision: without the ui/operator header — or with an inherited
 * key such as `constructor` — it is refused and the refusal is recorded. The
 * reason is required and bounded. Outcomes map to 404 / 409.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { fakeParkDb } from '../../services/workflow/auto-run/parallel/__tests__/fake-park-db.test-support';
import { runningRow } from '../../services/workflow/auto-run/parallel/__tests__/fake-theme-auto-run.test-support';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config/database', () => ({ prisma: {} }));
type Outcome =
  | { ok: true; themeId: number; until: string }
  | { ok: false; reason: 'not_found' | 'not_in_slot' | 'running' | 'already_parked' };
let outcome: Outcome = { ok: true, themeId: 3, until: '2026-11-28T16:00:00.000Z' };
const actualRelease = {
  ...(await import('../../services/workflow/auto-run/parallel/park-release')),
};
const realRelease = actualRelease.releaseThemeSlotByOperator;
let realDb: Parameters<typeof realRelease>[0] | null = null;
const releaseThemeSlotByOperator = mock(
  async (_prisma: unknown, _taskId: number, _request: { reason: string; source: string }) =>
    realDb ? realRelease(realDb, _taskId, _request, { afterRelease: () => {} }) : outcome,
);
mock.module('../../services/workflow/auto-run/parallel/park-release', () => ({
  releaseThemeSlotByOperator,
  parkAndReleaseSlot: actualRelease.parkAndReleaseSlot,
  THEME_SLOT_PARKED_CAUSE: 'theme_slot_parked',
  OPERATOR_RELEASE_CAUSE: 'theme_slot_released_by_operator',
  OPERATOR_HOLD_MS: 30 * 60_000,
}));
const recordTransition = mock(async (_p: Record<string, unknown>) => {});
mock.module('../../services/workflow/transition-recorder', () => ({ recordTransition }));

const { default: routes } = await import('./theme-slot-release.routes');

const REASON = '1590 が保留のまま2件目の枠を占めている';
const post = (
  body: unknown,
  headers: Record<string, string> = { 'x-rapitas-source': 'operator' },
  id = '5',
) =>
  routes.handle(
    new Request(`http://localhost/workflow/tasks/${id}/release-theme-slot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  realDb = null;
  outcome = { ok: true, themeId: 3, until: '2026-11-28T16:00:00.000Z' };
  releaseThemeSlotByOperator.mockClear();
  recordTransition.mockClear();
});

describe('POST /workflow/tasks/:taskId/release-theme-slot', () => {
  test('queued読取後にrunnerが取得した場合は409で枠と実行を保持する', async () => {
    const db = fakeParkDb({
      runs: [runningRow({ themeId: 3, currentTaskId: 5, companionTasksJson: '[]' })],
      items: [{ id: 50, taskId: 5, themeId: 3, status: 'queued', result: null }],
    });
    const read = db.prisma.workflowQueueItem.findFirst;
    db.prisma.workflowQueueItem.findFirst = async (args) => {
      const snapshot = { ...(await read(args))! };
      db.items[0]!.status = 'running';
      return snapshot;
    };
    realDb = {
      ...db.prisma,
      task: {
        findUnique: async () => ({ themeId: 3, workflowStatus: 'plan_approved' }),
      },
    } as unknown as Parameters<typeof realRelease>[0];
    expect((await post({ reason: REASON })).status).toBe(409);
    expect(db.items[0]).toMatchObject({ status: 'running', result: null });
    expect(db.runs[0]!.currentTaskId).toBe(5);
    expect(db.transitions).toHaveLength(0);
  });

  test('理由の保存失敗はHTTP成功を返さず、枠を保持する', async () => {
    const db = fakeParkDb({
      runs: [runningRow({ themeId: 3, currentTaskId: 5, companionTasksJson: '[]' })],
      items: [{ id: 50, taskId: 5, themeId: 3, status: 'queued', result: null }],
    });
    db.prisma.workflowTransition.create = async () => {
      throw new Error('監査保存失敗');
    };
    realDb = {
      ...db.prisma,
      task: {
        findUnique: async () => ({ themeId: 3, workflowStatus: 'plan_approved' }),
      },
    } as unknown as Parameters<typeof realRelease>[0];
    expect((await post({ reason: REASON })).status).toBe(500);
    expect(db.runs[0]!.currentTaskId).toBe(5);
    expect(db.items[0]!.result).toBeNull();
  });
  test('releases with the operator header and a reason; the task is not ended', async () => {
    const res = await post({ reason: REASON });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      released: true,
      themeId: 3,
      kind: 'operator',
      until: '2026-11-28T16:00:00.000Z',
    });
    expect(releaseThemeSlotByOperator.mock.calls[0]?.[1]).toBe(5);
    expect(releaseThemeSlotByOperator.mock.calls[0]?.[2]).toEqual({
      reason: REASON,
      source: 'オペレーター代理',
    });
  });

  test('the ui header is accepted too', async () => {
    expect((await post({ reason: REASON }, { 'x-rapitas-source': 'ui' })).status).toBe(200);
  });

  test.each([
    ['no header', {}],
    ['an agent label', { 'x-rapitas-source': 'agent' }],
    ['an inherited key', { 'x-rapitas-source': 'constructor' }],
  ])('refuses %s with 403 and records the refusal', async (_label, headers) => {
    const res = await post({ reason: REASON }, headers as Record<string, string>);
    expect(res.status).toBe(403);
    expect(releaseThemeSlotByOperator).not.toHaveBeenCalled();
    expect(recordTransition.mock.calls[0]?.[0]).toMatchObject({
      taskId: 5,
      cause: 'theme_slot_release_blocked',
      invariantViolation: true,
    });
  });

  test.each([
    ['missing', {}],
    ['blank', { reason: '   ' }],
    ['not a string', { reason: 42 }],
    ['over 500 characters', { reason: 'x'.repeat(501) }],
  ])('refuses a reason that is %s with 400', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(releaseThemeSlotByOperator).not.toHaveBeenCalled();
  });

  test('a reason of exactly 500 characters is accepted', async () => {
    expect((await post({ reason: 'x'.repeat(500) })).status).toBe(200);
  });

  test('an invalid task id is 400', async () => {
    expect((await post({ reason: REASON }, undefined, 'abc')).status).toBe(400);
  });

  test.each([
    ['not_found', 404],
    ['not_in_slot', 404],
    ['running', 409],
    ['already_parked', 409],
  ] as const)('outcome %s maps to %i', async (reason, status) => {
    outcome = { ok: false, reason };
    const res = await post({ reason: REASON });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ success: false, error: reason });
  });
});
