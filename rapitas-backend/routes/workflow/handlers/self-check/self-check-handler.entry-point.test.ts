/**
 * self-check-handler.entry-point.test
 *
 * Task 2130: POST /workflow/tasks/:taskId/self-check reports the plan's
 * production-entry rows no changed test mentions. Only the logger, the DB and a
 * failable readFile are replaced; git and the check itself are real.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as realFs from 'node:fs/promises';
import { rmSync } from 'node:fs';
import {
  ENTRY_TEST,
  PART_ONLY_TEST,
  TEST_PATH,
  createFakeDb,
  makeWorktree,
} from '../../../../services/workflow/entry-point-check/entry-point-check.fixtures';

const readFileOriginal = realFs.readFile;
let failTestRead = false;
mock.module('node:fs/promises', () => ({
  ...realFs,
  // Only the check's own read of a test file fails; the diff's read stays real.
  readFile: (async (...args: Parameters<typeof readFileOriginal>) => {
    const stack = new Error().stack ?? '';
    if (failTestRead && stack.includes('entry-point-read')) throw new Error('EACCES');
    return readFileOriginal(...args);
  }) as typeof readFileOriginal,
}));

const db = createFakeDb();
type Event = { eventType: string; payload: string; correlationId?: string };
const events = () => db.state.events as Event[];
const matching = (where: { eventType?: string; correlationId?: string }) =>
  events().filter(
    (e) =>
      (!where.eventType || e.eventType === where.eventType) &&
      (!where.correlationId || e.correlationId === where.correlationId),
  );
const prisma = {
  ...db.prisma,
  timelineEvent: {
    ...db.prisma.timelineEvent,
    findMany: async ({ where }: { where: Record<string, string> }) =>
      [...matching(where)].reverse(),
    count: async ({ where }: { where: Record<string, string> }) => matching(where).length,
  },
};
const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../../../config/logger', () => ({ createLogger: silent, logger: silent() }));
mock.module('../../../../config', () => ({ prisma, createLogger: silent }));
mock.module('../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));

const { handleSelfCheck } = await import('./self-check-handler');
const { defaultSelfCheckDeps } = await import('../../../../services/workflow/self-check');

const TASK = 2130;
const worktrees: string[] = [];

/** A git worktree whose one test file is untracked. */
function gitWorktree(content: string): string {
  const root = makeWorktree(content);
  worktrees.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-b', 'dev');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'i');
  return root;
}

/** Default collaborators, with everything but the entry rows already passing. */
const passingDeps = () => ({
  ...defaultSelfCheckDeps(),
  readTask: async () => ({
    title: 't',
    workflowStatus: db.state.status,
    acceptanceCriteria: null,
    description: null,
  }),
  latestJob: async () => ({
    runId: 'r1',
    status: 'completed' as const,
    ok: true,
    unverifiable: false,
    fingerprintAtFinish: 'fp',
  }),
  currentFingerprint: async () => 'fp',
});

interface Response {
  success: boolean;
  ready: boolean;
  blockers: Array<{ kind: string; detail: string }>;
  notes: Array<{ kind: string; detail: string }>;
}

const ctx = () => ({
  params: { taskId: String(TASK) },
  body: { runId: 'r1', rows: [] },
  set: {} as { status?: number },
});
const check = async () => (await handleSelfCheck(ctx(), passingDeps(), async () => {})) as Response;

const ENTRY_KIND = 'missing_entry_point_test';
const NOTE_KIND = 'entry_point_returned';
const returnRecord = (metadata: string) => ({
  taskId: TASK,
  cause: 'entry_point_hold',
  toStatus: 'plan_approved',
  metadata,
});
const rowOf = async (component: string, entry: string) => {
  const { rowKey } =
    await import('../../../../services/workflow/entry-point-check/entry-point-match');
  return rowKey({ component, entry });
};
/** The stored record of the PLAN_1898 row PART_ONLY_TEST misses. */
const missedRowRecord = async () =>
  returnRecord(
    JSON.stringify({
      rows: [
        {
          key: await rowOf(
            '`VERIFY_CLAIM_GUIDANCE_JA`',
            '`routes/agents/execution/shared/instruction-builder.ts` の `buildFullInstruction` が呼ぶ `buildWorkflowDisabledSection`',
          ),
        },
      ],
    }),
  );
const TWO_ROWS = `## 本番の入口

| 部品 | 本番の入口 | 確かめるテストの名前 |
| --- | --- | --- |
| \`one\` | \`firstEntry\` | \`t1\` |
| \`two\` | \`secondEntry\` | \`t2\` |
`;
const ORIGINAL_PLAN = db.state.plan;

beforeEach(() => {
  failTestRead = false;
  db.state.status = 'plan_approved';
  db.state.plan = ORIGINAL_PLAN;
  db.state.worktree = gitWorktree(PART_ONLY_TEST);
  db.state.transitions.length = 0;
  db.state.events.length = 0;
});

afterAll(() => {
  for (const root of worktrees) rmSync(root, { recursive: true, force: true });
});

describe('self-check entry-point rows', () => {
  test.each(['plan_approved', 'research_done'])(
    '場面1: 入口が現れない行は作業中の状態で止める (%s)',
    async (status) => {
      db.state.status = status;

      const res = await check();

      expect(res.ready).toBe(false);
      expect(res.blockers.map((b) => b.kind)).toEqual([ENTRY_KIND]);
      expect(res.blockers[0]!.detail).toContain('buildFullInstruction');
      expect(res.blockers[0]!.detail).toContain(
        'ワークフロー無効モードの指示にも置換で埋めない指示が入る',
      );
      expect(res.blockers[0]!.detail).toContain('run-verification をやり直す');
      expect(db.state.status).toBe(status);
      expect(db.state.transitions).toHaveLength(0);
      expect(db.state.events).toHaveLength(0);
    },
  );

  test('場面1: 既定の依存でも入口の行を返す', async () => {
    const res = (await handleSelfCheck(ctx())) as Response;

    expect(res.success).toBe(true);
    expect(res.ready).toBe(false);
    expect(res.blockers.map((b) => b.kind)).toContain(ENTRY_KIND);
    expect(db.state.transitions).toHaveLength(0);
    // The only write is the self-check record that was saved before this task.
    expect(events().map((e) => e.eventType)).toEqual(['self_check_recorded']);
    expect(events()[0]!.payload).toContain(ENTRY_KIND);
  });

  test('場面2: 入口を通すテストがあれば通る', async () => {
    db.state.worktree = gitWorktree(ENTRY_TEST);

    expect(await check()).toMatchObject({ success: true, ready: true, blockers: [] });
  });

  test.each([
    ['表が無い', '# plan'],
    [
      '照合できる名前が無い',
      '## 本番の入口\n\n| 部品 | 本番の入口 | 確かめるテストの名前 |\n| --- | --- | --- |\n| 部品 | 画面の操作 | `t` |\n',
    ],
  ])('場面3: 表や名前が無ければ止めない (%s)', async (_, plan) => {
    db.state.plan = plan;

    const res = await check();

    expect(res).toMatchObject({ ready: true, blockers: [] });
    expect(res.notes.map((n) => n.kind)).not.toContain(NOTE_KIND);
  });

  test.each([
    [
      'plan の読み取り失敗',
      () => {
        Object.defineProperty(db.state, 'plan', {
          configurable: true,
          get: () => {
            throw new Error('database is locked');
          },
        });
        return () =>
          Object.defineProperty(db.state, 'plan', {
            configurable: true,
            writable: true,
            value: ORIGINAL_PLAN,
          });
      },
    ],
    [
      'plan の行が無い',
      () => {
        db.state.plan = null;
        return () => {};
      },
    ],
    [
      'git でない作業場所',
      () => {
        const root = makeWorktree(PART_ONLY_TEST);
        worktrees.push(root);
        db.state.worktree = root;
        return () => {};
      },
    ],
    [
      '本文の読み取り失敗',
      () => {
        failTestRead = true;
        return () => {};
      },
    ],
  ])('場面4: 読めなければ止めない (%s)', async (_, arrange) => {
    const restore = arrange();
    try {
      expect(await check()).toMatchObject({ success: true, ready: true, blockers: [] });
      expect(db.state.events).toHaveLength(0);
      expect(db.state.transitions).toHaveLength(0);
    } finally {
      restore();
    }
  });

  test('場面5: 返却済みの行は注記にする', async () => {
    db.state.transitions.push(await missedRowRecord());

    const res = await check();

    expect(res).toMatchObject({ ready: true, blockers: [] });
    const note = res.notes.find((n) => n.kind === NOTE_KIND);
    expect(note?.detail).toContain('buildFullInstruction');
    expect(db.state.transitions).toHaveLength(1);
    expect(db.state.events).toHaveLength(0);
  });

  test('返却済みと未返却の行を分ける', async () => {
    db.state.plan = TWO_ROWS;
    db.state.transitions.push(
      returnRecord(JSON.stringify({ rows: [{ key: await rowOf('`one`', '`firstEntry`') }] })),
    );

    const res = await check();

    const blocker = res.blockers.find((b) => b.kind === ENTRY_KIND);
    expect(blocker?.detail).toContain('secondEntry');
    expect(blocker?.detail).not.toContain('firstEntry');
    const note = res.notes.find((n) => n.kind === NOTE_KIND);
    expect(note?.detail).toContain('firstEntry');
    expect(note?.detail).not.toContain('secondEntry');
  });

  test('差分にテストが無ければ止めない', async () => {
    rmSync(`${db.state.worktree}/${TEST_PATH}`);

    expect(await check()).toMatchObject({ ready: true, blockers: [] });
  });

  test('返却の記録が壊れていれば止めない', async () => {
    db.state.transitions.push(returnRecord('{broken'));

    const res = await check();

    expect(res).toMatchObject({ ready: true, blockers: [] });
    expect(res.notes.map((n) => n.kind)).not.toContain(NOTE_KIND);
  });
});
