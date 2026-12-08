/**
 * auto-run-card-status — why a 「次に着手」 task has not started
 *
 * The task list's card status must carry the wait reason for picked tasks, so
 * the card can say what they wait for and whether to step in (2026-12-06).
 */
import { describe, test, expect, mock, afterEach } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';

let restartWaitStartedAt: number | null = null;
mock.module('../scheduling/auto-restart-merged-code/restart-wait', () => ({
  getRestartWaitStartedAt: () => restartWaitStartedAt,
  isRestartWaitActive: () => restartWaitStartedAt != null,
}));

const { attachAutoRunCardStatus } = await import('./auto-run-card-status');
const { markVerifyReviewDecided, resetVerifyReviewStage } =
  await import('../workflow/verify-review-stage');
type Row = import('./auto-run-card-status').TaskLikeForAutoRunCardStatus;

const devTheme = { isDevelopment: true, workingDirectory: 'C:/Projects/rapitas' };
const ago = (m: number) => new Date(Date.now() - m * 60_000);

function prismaWith(opts: {
  items: Array<{ taskId: number; status: string; updatedAt: Date }>;
  executing: number[];
}): PrismaClient {
  return {
    themeAutoRun: {
      findMany: async () => [
        { themeId: 1, currentTaskId: 1819, companionTasksJson: JSON.stringify([{ taskId: 1806 }]) },
      ],
    },
    workflowQueueItem: {
      findMany: async ({ where }: { where: { status: { in: string[] } } }) =>
        opts.items.filter((i) => where.status.in.includes(i.status)),
    },
    agentExecution: {
      findMany: async () => opts.executing.map((taskId) => ({ session: { config: { taskId } } })),
    },
    userSettings: { findFirst: async () => ({ autoRunMaxConcurrency: 2 }) },
    task: { findMany: async () => [] },
    workflowTransition: { findFirst: async () => null },
  } as unknown as PrismaClient;
}

const rows = (): Row[] => [
  { id: 1819, themeId: 1, parentId: null, status: 'todo', theme: devTheme },
  { id: 1806, themeId: 1, parentId: null, status: 'in-progress', theme: devTheme },
  { id: 1700, themeId: 1, parentId: null, status: 'todo', theme: devTheme },
];

describe('attachAutoRunCardStatus wait reason', () => {
  test('a pick held by a restart wait that waits on a stuck preparation is marked as needing action', async () => {
    restartWaitStartedAt = Date.now() - 8 * 60_000;
    const [pick, holder, other] = await attachAutoRunCardStatus(
      prismaWith({
        items: [
          { taskId: 1819, status: 'queued', updatedAt: ago(25) },
          { taskId: 1806, status: 'running', updatedAt: ago(30) },
        ],
        executing: [],
      }),
      rows(),
    );
    expect(pick.autoRunWaitReason).toMatchObject({
      kind: 'restart_wait',
      blockingTaskIds: [1806],
      needsAction: true,
    });
    // The stuck holder itself is a pick too: its own item runs with no agent.
    expect(holder.autoRunWaitReason).toMatchObject({ kind: 'preparing', needsAction: true });
    // Not picked → no reason.
    expect(other.autoRunWaitReason ?? null).toBeNull();
  });

  test('an executing pick carries no reason', async () => {
    restartWaitStartedAt = null;
    const [, holder] = await attachAutoRunCardStatus(
      prismaWith({
        items: [{ taskId: 1806, status: 'running', updatedAt: ago(30) }],
        executing: [1806],
      }),
      rows(),
    );
    expect(holder.autoRunWaitReason ?? null).toBeNull();
  });

  // NOTE: 2026-12-07 1826 had a running agent but its card said 「次に着手・理由不明」:
  // the card could not tell "executing" from "reason unreadable" in a null reason.
  test('an executing pick is not shown as next up', async () => {
    restartWaitStartedAt = null;
    const [pick, holder] = await attachAutoRunCardStatus(
      prismaWith({
        items: [
          { taskId: 1819, status: 'queued', updatedAt: ago(1) },
          { taskId: 1806, status: 'running', updatedAt: ago(30) },
        ],
        executing: [1806],
      }),
      rows(),
    );
    expect(holder.autoRunCurrent).toBe(false);
    expect(holder.autoRunQueued).toBe(false);
    // A pick that is not executing stays next up.
    expect(pick.autoRunCurrent).toBe(true);
  });

  test('when the reasons cannot be read, a pick stays next up (shown as unknown)', async () => {
    restartWaitStartedAt = null;
    const prisma = prismaWith({ items: [], executing: [1806] });
    (prisma as unknown as { agentExecution: { findMany: () => Promise<never> } }).agentExecution = {
      findMany: async () => {
        throw new Error('busy');
      },
    };
    const [, holder] = await attachAutoRunCardStatus(prisma, rows());
    expect(holder.autoRunCurrent).toBe(true);
  });
});

type Transition = { id: number; taskId: number; cause: string; createdAt: Date };

/** Applies taskId, NOT.cause.in and orderBy, so the reader's filters are really tested. */
function transitionTable(table: Transition[]) {
  return {
    findFirst: async (args: {
      where: { taskId: number; NOT?: { cause: { in: string[] } } };
      orderBy: Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>;
    }) => {
      const order = [args.orderBy].flat().flatMap((o) => Object.entries(o));
      const value = (row: Transition, key: string) => Number(row[key as 'id' | 'createdAt']);
      return (
        table
          .filter((r) => r.taskId === args.where.taskId)
          .filter((r) => !args.where.NOT?.cause.in.includes(r.cause))
          .sort((a, b) => {
            for (const [key, dir] of order) {
              const diff = value(a, key) - value(b, key);
              if (diff !== 0) return dir === 'desc' ? -diff : diff;
            }
            return 0;
          })[0] ?? null
      );
    },
  };
}

/** Card status of pick 1819 (no queue item, no agent) over the given transitions. */
async function pickWith(table: Transition[]) {
  restartWaitStartedAt = null;
  const prisma = prismaWith({ items: [], executing: [] });
  Object.assign(prisma, { workflowTransition: transitionTable(table) });
  const [pick] = await attachAutoRunCardStatus(prisma, rows());
  return pick.autoRunWaitReason;
}

const transition = (id: number, cause: string, createdAt: Date, taskId = 1819): Transition => ({
  id,
  taskId,
  cause,
  createdAt,
});

describe('attachAutoRunCardStatus: 検証の保存後の処理', () => {
  afterEach(() => resetVerifyReviewStage());

  test('保存後の遷移がカードの待ちの理由に届く', async () => {
    const at = ago(11);
    expect(await pickWith([transition(1, 'verifier_eligibility_settled', at)])).toEqual({
      kind: 'post_save',
      reviewStage: 'pending',
      blockingTaskIds: [],
      since: at.toISOString(),
      needsAction: false,
    });
  });

  test('合格の記録があれば完了前の検査中になる', async () => {
    markVerifyReviewDecided(1819);
    expect(await pickWith([transition(1, 'file_saved:verify', ago(2))])).toMatchObject({
      kind: 'post_save',
      reviewStage: 'checking',
    });
  });

  test('別のタスクの遷移は読まない', async () => {
    const reason = await pickWith([transition(1, 'file_saved:verify', ago(2), 1700)]);
    expect(reason?.kind).toBe('unknown');
  });

  test('同時刻の遷移は後の行を読む', async () => {
    const at = ago(2);
    const reason = await pickWith([
      transition(1, 'file_saved:verify', at),
      transition(2, 'verify_review_admitted', at),
    ]);
    expect(reason).toMatchObject({ kind: 'post_save', reviewStage: 'checking' });
  });

  test('記録専用の行を飛ばす', async () => {
    const reason = await pickWith([
      transition(1, 'verify_review_admitted', ago(5)),
      transition(2, 'auto_merge_held', ago(1)),
    ]);
    expect(reason).toMatchObject({ kind: 'post_save', reviewStage: 'checking' });
  });

  test('GitHub 障害待ちは保存後の表示にしない', async () => {
    const reason = await pickWith([
      transition(1, 'verify_review_admitted', ago(5)),
      transition(2, 'publish_outage_wait', ago(1)),
    ]);
    expect(reason?.kind).toBe('unknown');
  });

  test('遷移が読めなくても他の理由は残る', async () => {
    restartWaitStartedAt = null;
    const prisma = prismaWith({
      items: [{ taskId: 1819, status: 'queued', updatedAt: ago(1) }],
      executing: [],
    });
    Object.assign(prisma, {
      workflowTransition: {
        findFirst: async () => {
          throw new Error('busy');
        },
      },
    });
    const [pick] = await attachAutoRunCardStatus(prisma, rows());
    expect(pick.autoRunWaitReason?.kind).toBe('dispatch_pending');
  });
});
