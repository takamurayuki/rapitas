/**
 * ci-repair-close.routes tests
 *
 * POST /workflow/tasks/:taskId/ci-repair-round/close through the real route,
 * the real round reader and the real canContinueAutoMerge, against an in-memory
 * DB. No GitHub, no running backend. Run this file on its own: bun's
 * mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  id: number;
  taskId: number;
  cause: string;
  actor?: string;
  phase?: string;
  fromStatus?: string | null;
  toStatus: string;
  createdAt: Date;
  metadata: string | null;
}
interface QItem {
  id: number;
  taskId: number;
  status: string;
  currentPhase: string;
  priority: number;
  result: string | null;
  completedAt?: Date;
  errorMessage?: string;
}
type TaskRow = { id: number; status: string; workflowStatus: string | null; themeId: null };

const TASK = 1751;
let task: TaskRow;
let rows: Row[] = [];
let items: QItem[] = [];
let clock = 0;
/** Writes by "someone else"; they survive a rollback of the route's transaction. */
let external: Array<() => void> = [];
let beforeTx: (() => void) | null = null;
let afterQueueRead: (() => void) | null = null;
let failRoundRead = false;
let failTaskRead = false;
let failCreateCause: string | null = null;
/** State captured right after an injected interrupt. */
let interrupted = '';

const at = () => new Date(1_800_000_000_000 + ++clock * 1000);
const snapshot = () => JSON.stringify({ task, items, rows });
const add = (cause: string, toStatus = 'in_progress', metadata: object = {}) =>
  rows.push({
    id: rows.length + 1,
    taskId: TASK,
    cause,
    toStatus,
    createdAt: at(),
    metadata: JSON.stringify(metadata),
  });
const interrupt = (write: () => void) => () => {
  write();
  external.push(write);
  interrupted = snapshot();
};

type Where = { taskId?: number; cause?: string | { in: string[] } };
const matching = (where: Where): Row[] =>
  rows
    .filter((r) => where.taskId == null || r.taskId === where.taskId)
    .filter((r) =>
      where.cause == null
        ? true
        : typeof where.cause === 'string'
          ? r.cause === where.cause
          : where.cause.in.includes(r.cause),
    )
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

type QWhere = { id?: number; taskId?: number; status?: string };
const qMatch = (w: QWhere) =>
  items.filter(
    (i) =>
      (w.id == null || i.id === w.id) &&
      (w.taskId == null || i.taskId === w.taskId) &&
      (w.status == null || i.status === w.status),
  );

const db = {
  task: {
    findUnique: async (a: { where: { id: number } }) => {
      if (failTaskRead) throw new Error('db down');
      return a.where.id === task.id ? { ...task } : null;
    },
    updateMany: async (a: { where: Partial<TaskRow>; data: Partial<TaskRow> }) => {
      const keys = Object.keys(a.where) as Array<keyof TaskRow>;
      if (!keys.every((k) => task[k] === a.where[k])) return { count: 0 };
      Object.assign(task, a.data);
      return { count: 1 };
    },
  },
  workflowQueueItem: {
    findMany: async (a: { where: QWhere }) => {
      const found = qMatch(a.where).map((i) => ({ ...i }));
      afterQueueRead?.();
      return found;
    },
    updateMany: async (a: { where: QWhere; data: Partial<QItem> }) => {
      const hit = qMatch(a.where);
      for (const i of hit) Object.assign(i, a.data);
      return { count: hit.length };
    },
  },
  workflowTransition: {
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    findMany: async (a: { where: Where }) => {
      if (failRoundRead) throw new Error('db down');
      return matching(a.where);
    },
    create: async (a: { data: Omit<Row, 'id' | 'createdAt'> }) => {
      if (a.data.cause === failCreateCause) throw new Error('disk full');
      rows.push({ ...a.data, id: rows.length + 1, createdAt: at() });
      return {};
    },
  },
  agentExecution: {
    findFirst: async () => ({ id: 1, status: 'completed', startedAt: null }),
  },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
    beforeTx?.();
    const before = { task: { ...task }, rows: [...rows], items: items.map((i) => ({ ...i })) };
    try {
      return await fn(db);
    } catch (err) {
      task = before.task;
      rows = before.rows;
      items = before.items;
      for (const write of external) write();
      throw err;
    }
  },
};

const noop = { info() {}, warn() {}, error() {}, debug() {} };
mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

const { default: routes } = await import('./ci-repair-close.routes');
const { canContinueAutoMerge } = await import('../../services/workflow/auto-merge-task-guard');

const REASON = 'Browser E2E の期限切れで、コードの外の失敗';
const UI = { 'x-rapitas-source': 'ui' };
const post = (
  body: unknown = { reason: REASON },
  headers: Record<string, string> = UI,
  id: string = String(TASK),
) =>
  routes.handle(
    new Request(`http://localhost/workflow/tasks/${id}/ci-repair-round/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );

const guard = async () => {
  let reason: string | null = null;
  const ok = await canContinueAutoMerge(TASK, { onRefuse: (r) => (reason = r) });
  return { ok, reason: reason as string | null };
};
const metaOf = (cause: string) =>
  JSON.parse([...rows].reverse().find((r) => r.cause === cause)?.metadata ?? 'null');

/** Refused: the expected status and error, and nothing changed since `before`. */
const expectRefused = async (
  res: Response,
  status: number,
  error: string | null,
  before: string,
) => {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { success: boolean; error: string };
  expect(body.success).toBe(false);
  if (error) expect(body.error).toBe(error);
  expect(snapshot()).toBe(before);
};

beforeEach(() => {
  rows = [];
  clock = 0;
  external = [];
  beforeTx = null;
  afterQueueRead = null;
  failRoundRead = false;
  failTaskRead = false;
  failCreateCause = null;
  interrupted = '';
  task = { id: TASK, status: 'in-progress', workflowStatus: 'plan_approved', themeId: null };
  items = [
    {
      id: 9,
      taskId: TASK,
      status: 'queued',
      currentPhase: 'implement',
      priority: 60,
      result: JSON.stringify({ ciRepairAdmission: { transitionId: 3, attempt: 1 } }),
    },
  ];
  add('verify_awaiting_required_merge', 'verify_done');
  add('ci_repair', 'plan_approved', { headSha: 'a'.repeat(40) });
});

describe('closing an open CI-repair round', () => {
  test('T1 ui and a reason: records both rows, cancels the repair item, lifts the guard', async () => {
    expect(await guard()).toEqual({ ok: false, reason: 'ci_repair_unsettled:not_verify_done' });

    const res = await post({ reason: `  ${REASON}  ` });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      taskId: TASK,
      workflowStatus: 'verify_done',
      cancelledQueueItemIds: [9],
    });

    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
    expect(items[0]).toMatchObject({
      status: 'cancelled',
      errorMessage: 'ci repair closed by operator',
    });
    expect(items[0].completedAt).toBeInstanceOf(Date);
    expect(rows.slice(-2).map((r) => r.cause)).toEqual([
      'ci_repair_settled',
      'verify_awaiting_required_merge',
    ]);
    expect(rows.slice(-2)).toMatchObject([
      { actor: 'user', phase: 'verify', fromStatus: 'plan_approved', toStatus: 'verify_done' },
      { actor: 'user', phase: 'verify', fromStatus: 'verify_done', toStatus: 'verify_done' },
    ]);
    expect(metaOf('ci_repair_settled')).toEqual({
      source: 'operator',
      closedBy: 'ユーザー操作',
      reason: REASON,
      failedHead: 'a'.repeat(40),
      fromTaskStatus: 'in-progress',
      cancelledQueueItemIds: [9],
    });
    expect(metaOf('verify_awaiting_required_merge')).toEqual({
      source: 'ci_repair_settled',
      closedBy: 'ユーザー操作',
    });
    expect(await guard()).toEqual({ ok: true, reason: null });
  });

  test('T2 a blocked task whose repair publication failed goes back to the merge path', async () => {
    task.status = 'blocked';
    task.workflowStatus = 'in_progress';
    add('ci_repair_publish_failed', 'in_progress', { outcome: 'push_failed' });
    expect(await guard()).toEqual({ ok: false, reason: 'task_not_active' });

    expect((await post()).status).toBe(200);
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
    expect(metaOf('ci_repair_settled').fromTaskStatus).toBe('blocked');
    expect((await guard()).ok).toBe(true);
  });

  test('T2b the in_progress spelling is accepted too; the header is case-insensitive', async () => {
    task.status = 'in_progress';
    expect((await post(undefined, { 'x-rapitas-source': 'UI' })).status).toBe(200);
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
    expect((await guard()).ok).toBe(true);
  });

  test('T9 running and non-repair items stay; a long reason is stored as 500 characters', async () => {
    const base = { taskId: TASK, currentPhase: 'implement', result: null };
    items = [
      { ...base, id: 1, status: 'running', priority: 60 },
      { ...base, id: 2, status: 'queued', priority: 10 },
    ];
    const before = JSON.stringify(items);
    const res = await post({ reason: 'x'.repeat(501) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ cancelledQueueItemIds: [] });
    expect(JSON.stringify(items)).toBe(before);
    expect(metaOf('ci_repair_settled').reason).toBe('x'.repeat(500));
  });

  test('a second send after success is refused and adds no record', async () => {
    expect((await post()).status).toBe(200);
    const before = snapshot();
    await expectRefused(await post(), 409, 'not_in_round', before);
  });
});

describe('refusals change nothing', () => {
  const sources: Array<Record<string, string>> = [
    {},
    { 'x-rapitas-source': 'operator' },
    { 'x-rapitas-source': 'agent' },
    { 'x-rapitas-source': 'constructor' },
  ];
  test.each(sources)('T3 source %o is refused with 403', async (headers) => {
    const before = snapshot();
    await expectRefused(await post({ reason: REASON }, headers), 403, null, before);
  });

  const bodies: unknown[] = [{}, { reason: '' }, { reason: '   ' }, { reason: 5 }, null];
  test.each(bodies.map((b) => [JSON.stringify(b), b]))(
    'T4 body %s is refused with 400',
    async (_label, body) => {
      const before = snapshot();
      await expectRefused(await post(body), 400, null, before);
    },
  );

  test.each(['abc', '0', '5e2'])('T4 taskId %s is refused with 400', async (id) => {
    const before = snapshot();
    await expectRefused(await post(undefined, UI, id), 400, 'invalid taskId', before);
  });

  test('T5 an unknown task is 404', async () => {
    const before = snapshot();
    await expectRefused(await post(undefined, UI, '999'), 404, 'not_found', before);
  });

  test.each([
    ['done', 'verify_done'],
    ['completed', 'completed'],
    ['cancelled', 'plan_approved'],
    ['todo', 'draft'],
    ['in-progress', 'completed'],
  ])('T5 status %s / %s is 409', async (status, workflowStatus) => {
    task.status = status;
    task.workflowStatus = workflowStatus;
    const before = snapshot();
    await expectRefused(await post(), 409, 'status_ineligible', before);
  });

  test('T5 a closed round is 409', async () => {
    add('verify_awaiting_required_merge', 'verify_done');
    const before = snapshot();
    await expectRefused(await post(), 409, 'not_in_round', before);
  });

  test('T5 a task that never had a repair is 409', async () => {
    rows = [];
    const before = snapshot();
    await expectRefused(await post(), 409, 'not_in_round', before);
  });

  test('T6 an unreadable round record is 500', async () => {
    failRoundRead = true;
    const before = snapshot();
    await expectRefused(await post(), 500, 'round_unreadable', before);
  });

  test('T6 an unreadable task is 500', async () => {
    failTaskRead = true;
    const before = snapshot();
    await expectRefused(await post(), 500, 'task_unreadable', before);
  });

  test('T7 the task state changed just before the write → 409', async () => {
    beforeTx = interrupt(() => void (task.status = 'cancelled'));
    const res = await post();
    await expectRefused(res, 409, 'task_changed', interrupted);
  });

  test('T7 the round was closed just before the write → 409', async () => {
    const hold: Row = {
      id: 99,
      taskId: TASK,
      cause: 'verify_awaiting_required_merge',
      toStatus: 'verify_done',
      createdAt: new Date(1_900_000_000_000),
      metadata: null,
    };
    beforeTx = interrupt(() => {
      if (!rows.includes(hold)) rows.push(hold);
    });
    const res = await post();
    await expectRefused(res, 409, 'not_in_round', interrupted);
  });

  test('T7 the repair item was dispatched after it was read → 409', async () => {
    // This interrupt lands inside the transaction, so the expected state is the one
    // before the request plus only the other writer's change.
    const dispatched = JSON.parse(snapshot()) as { items: QItem[] };
    dispatched.items[0].status = 'running';
    afterQueueRead = interrupt(() => void (items[0].status = 'running'));
    const res = await post();
    await expectRefused(res, 409, 'queue_changed', JSON.stringify(dispatched));
  });

  test('T8 the second record fails → 500 and every write is rolled back', async () => {
    failCreateCause = 'verify_awaiting_required_merge';
    const before = snapshot();
    await expectRefused(await post(), 500, 'write_failed', before);
  });
});
