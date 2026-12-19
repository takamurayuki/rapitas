/**
 * screen-mock-backstop.test
 *
 * The check after the plan (#2056): a plan that changes screen files without a chosen mock and
 * without an internal-fix declaration is taken back and asked about.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

type Row = { cause: string; toStatus: string; fromStatus: string; metadata: string };
let status = 'plan_created';
let planText: string | null = null;
let research = '';
let chosen = false;
let planReadFails = false;
let archiveFails = false;
let askFails = false;
let writeFails = false;
const rows: Row[] = [];
const archived: string[] = [];

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const updateMany = async (a: {
  where: { workflowStatus?: string };
  data: { workflowStatus: string };
}) => {
  if (a.where.workflowStatus && a.where.workflowStatus !== status) return { count: 0 };
  status = a.data.workflowStatus;
  return { count: 1 };
};
const create = async (a: { data: Row }) => {
  if (writeFails) throw new Error('write failed');
  rows.push(a.data);
  return {};
};
const prisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const before = status;
    try {
      return await fn({ task: { updateMany }, workflowTransition: { create } });
    } catch (err) {
      status = before;
      throw err;
    }
  },
  task: {
    findUnique: async () => ({ id: 2056, title: '画面', description: '', workflowStatus: status }),
    updateMany,
  },
  workflowFile: {
    findFirst: async () => {
      if (planReadFails) throw new Error('read failed');
      return planText === null ? null : { content: planText };
    },
  },
  workflowTransition: {
    findFirst: async (a: { where: { cause?: string } }) =>
      a.where.cause === 'screen_mock_chosen' && chosen ? { id: 1 } : null,
    create,
  },
};
mock.module('../../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../../config/database', () => ({ prisma }));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../workflow-file-utils', () => ({
  readWorkflowFile: async (_id: number, type: string) => (type === 'research' ? research : null),
  writeWorkflowFile: async () => '',
  archiveWorkflowFile: async (_id: number, type: string) => {
    if (archiveFails) throw new Error('archive failed');
    archived.push(type);
    return true;
  },
}));
const askScreenMock = mock(async (_task: unknown, _input: unknown) => {
  if (askFails) throw new Error('ask failed');
  status = 'awaiting_question';
  return true;
});
mock.module('./screen-mock-settle', () => ({ askScreenMock }));

const { applyScreenMockPlanBackstop } = await import('./screen-mock-backstop');
const { registerCritique } = await import('../phase-critic/critic-inflight');

const planWith = (files: string[]) =>
  '# 計画\n\n```json:plan-declaration\n' +
  JSON.stringify({ version: 1, files, commands: [], externalHosts: [] }) +
  '\n```\n';
const researchWith = (extra: object) =>
  `\`\`\`json task-fit\n${JSON.stringify({ plannedFiles: ['src/a.tsx'], ...extra })}\n\`\`\``;
const run = (onSettled: () => Promise<void> = async () => {}) =>
  applyScreenMockPlanBackstop(2056, onSettled);
const tick = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  status = 'plan_created';
  planText = planWith(['src/pages/SettingsPage.tsx']);
  research = researchWith({ changesScreen: false });
  chosen = false;
  planReadFails = false;
  writeFails = false;
  archiveFails = false;
  askFails = false;
  rows.length = 0;
  archived.length = 0;
  askScreenMock.mockClear();
});

describe('applyScreenMockPlanBackstop', () => {
  it('stops an undeclared screen change for every screen extension', async () => {
    for (const ext of ['tsx', 'jsx', 'vue', 'svelte', 'css', 'html']) {
      status = 'plan_created';
      planText = planWith(['src/store.ts', `src/pages/Page.${ext}`]);
      expect((await run()).verdict).toBe('stopped');
      expect(status).toBe('awaiting_question');
    }
    expect(askScreenMock).toHaveBeenCalledTimes(6);
  });

  it('takes the plan back, records why and asks for mocks', async () => {
    expect(await run()).toEqual({ verdict: 'stopped', status: 'awaiting_question' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cause: 'screen_mock_plan_backstop',
      fromStatus: 'plan_created',
      toStatus: 'research_done',
    });
    expect(archived).toEqual(['plan']);
    expect(askScreenMock.mock.calls[0][1]).toMatchObject({
      round: 1,
      fromStatus: 'research_done',
      claim: true,
    });
  });

  it('goes on with an internal-fix declaration', async () => {
    research = researchWith({ screenInternalFix: { declared: true, reason: '型の整理' } });
    expect((await run()).verdict).toBe('clear');
    expect(status).toBe('plan_created');
    expect(askScreenMock).not.toHaveBeenCalled();
  });

  it('ignores the declaration when the research says the screen changes', async () => {
    research = researchWith({
      changesScreen: true,
      screenInternalFix: { declared: true, reason: 'x' },
    });
    expect((await run()).verdict).toBe('stopped');
  });

  it('goes on when a mock was already chosen', async () => {
    chosen = true;
    expect((await run()).verdict).toBe('clear');
    expect(status).toBe('plan_created');
  });

  it('types and tests only stay quiet', async () => {
    planText = planWith(['src/types.ts', 'src/a.d.ts', 'src/a.test.tsx', 'src/__tests__/b.tsx']);
    expect((await run()).verdict).toBe('clear');
    expect(askScreenMock).not.toHaveBeenCalled();
  });

  it('no declared files is clear', async () => {
    for (const text of [null, '', planWith([]), '# 計画だけ']) {
      planText = text;
      expect((await run()).verdict).toBe('clear');
    }
    expect(rows).toHaveLength(0);
  });

  it('two backstop runs ask once', async () => {
    const [a, b] = await Promise.all([run(), run()]);
    expect([a.verdict, b.verdict]).toEqual(['stopped', 'stopped']);
    expect(askScreenMock).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it('harvested plan is stopped again', async () => {
    await run();
    status = 'plan_created';
    expect((await run()).verdict).toBe('stopped');
    expect(status).toBe('awaiting_question');
  });

  it('defers while critique runs', async () => {
    let settle!: () => void;
    registerCritique(2056, new Promise<void>((r) => (settle = r)));
    const onSettled = mock(async () => {});
    expect((await run(onSettled)).verdict).toBe('deferred');
    expect(status).toBe('plan_created');
    expect(onSettled).not.toHaveBeenCalled();
    settle();
    await tick();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('unreadable plan is not approved', async () => {
    planReadFails = true;
    expect((await run()).verdict).toBe('unreadable');
    expect(status).toBe('plan_created');
    expect(askScreenMock).not.toHaveBeenCalled();
  });

  // The status is already back at research_done when these steps fail (#2056 F2).
  const failsAfterRollback = async (fail: () => void, heal: () => void) => {
    fail();
    expect(await run()).toEqual({ verdict: 'stopped', status: 'research_done' });
    heal();
    // The planner saves the plan again: the same check stops it and asks.
    status = 'plan_created';
    expect(await run()).toEqual({ verdict: 'stopped', status: 'awaiting_question' });
  };

  it('reports research_done when archiving fails', async () => {
    await failsAfterRollback(
      () => (archiveFails = true),
      () => (archiveFails = false),
    );
    expect(askScreenMock).toHaveBeenCalledTimes(1);
  });

  it('reports research_done when asking fails', async () => {
    await failsAfterRollback(
      () => (askFails = true),
      () => (askFails = false),
    );
    expect(askScreenMock).toHaveBeenCalledTimes(2);
  });

  it('stops when the rollback cannot be written', async () => {
    writeFails = true;
    expect(await run()).toEqual({ verdict: 'stopped', status: 'plan_created' });
    expect(askScreenMock).not.toHaveBeenCalled();
    expect(archived).toEqual([]);
  });
});
