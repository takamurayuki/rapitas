/**
 * selection-fingerprint
 *
 * Reads, in a fixed handful of queries, every input a theme's candidate
 * selection judges on (task 1673, decision d1: all inputs): the theme's
 * top-level open tasks, the running opponents, plan versions, dependency
 * rows, active queue items of the repository's themes, the concurrency and
 * global switch settings, and the open-PR / CI-wait context. Two equal
 * fingerprints mean the selection would judge the same rows again.
 * Not responsible for comparing or storing results — see selection-reuse-cache.
 */
import type { PrismaClient } from '../../../../generated/prisma-postgres';
// Namespace import: tests mock auto-run-concurrency with only the functions they use.
import * as concurrency from '../auto-run-concurrency';
import { repositoryThemeIds } from '../parallel/repository-peers';
import type { ReuseOpponent } from './selection-reuse-types';

/** The open-PR / CI-wait context a selection was given (read fresh each tick). */
export interface FingerprintScope {
  openPrFiles: string[];
  strict?: boolean;
  ciWaitPrFiles?: string[];
  ciWaitUnknown?: boolean;
}

/** Everything the caller already holds that the selection depends on. */
export interface FingerprintInput {
  themeId: number;
  role: 'head' | 'companion';
  order: 'priority' | 'created';
  skipIds: number[];
  globalActive: number;
  successRate: number | null;
  opponents: ReuseOpponent[];
  cwd: string | null;
  scope: FingerprintScope | undefined;
}

/** A read fingerprint. */
export interface SelectionFingerprint {
  /** Canonical text of every input; equal text = equal inputs. / 入力の正規形 */
  key: string;
  /** Tasks that have a plan row. / 計画の行があるタスク */
  planTaskIds: Set<number>;
}

const ACTIVE_QUEUE_STATUSES = ['queued', 'running', 'waiting_approval'];
const byId = <T extends { id: number }>(rows: T[]) => [...rows].sort((a, b) => a.id - b.id);
const sorted = (xs: readonly (string | number)[]) =>
  [...xs].sort((a, b) => String(a).localeCompare(String(b)));

/**
 * Read the selection fingerprint. Any failed read throws, so the caller falls
 * back to judging (never reuses on a partial read).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param input - Inputs the caller holds / 呼び出し元が持つ入力
 * @returns The fingerprint / 指紋
 * @throws {Error} When any read fails / 読み取り失敗時
 */
export async function readSelectionFingerprint(
  prisma: PrismaClient,
  input: FingerprintInput,
): Promise<SelectionFingerprint> {
  const { themeId } = input;
  // NOTE: the candidate rows are read as a SUPERSET of selectNextTask's where
  // clause on purpose — copying that clause here would drift from it later.
  const tasks = await prisma.task.findMany({
    where: { themeId, parentId: null, status: { in: ['todo', 'in-progress'] } },
    select: {
      id: true,
      status: true,
      workflowStatus: true,
      workflowMode: true,
      priority: true,
      createdAt: true,
      complexityScore: true,
      description: true,
      workflowDisabled: true,
      autoRunExcluded: true,
      haltReason: true,
      // Catches a value that changed and changed back while the filter judged.
      updatedAt: true,
    },
  });
  const opponentIds = input.opponents.map((o) => o.taskId);
  const opponentSet = new Set(opponentIds);
  // Opponents' updatedAt is left out: a running task is written every few
  // seconds, which would make the fingerprint differ on every tick.
  const opponentRows = opponentIds.length
    ? await prisma.task.findMany({
        where: { id: { in: opponentIds } },
        select: { id: true, description: true, workflowStatus: true, workflowMode: true },
      })
    : [];
  const ids = [...new Set([...tasks.map((t) => t.id), ...opponentIds])];
  const [plans, dependencies, repo, limit, perTheme, settings] = await Promise.all([
    prisma.workflowFile.findMany({
      where: { taskId: { in: ids }, fileType: 'plan' },
      select: { taskId: true, sha256: true, updatedAt: true },
    }),
    prisma.taskDependency.findMany({
      where: { OR: [{ taskId: { in: ids } }, { dependsOnTaskId: { in: ids } }] },
      select: {
        id: true,
        taskId: true,
        dependsOnTaskId: true,
        dependsOn: { select: { status: true } },
      },
    }),
    repositoryThemeIds(prisma, themeId, input.cwd, { strict: true }),
    concurrency.resolveAutoRunMaxConcurrency(prisma),
    concurrency.resolveAutoRunMaxConcurrencyPerTheme(prisma),
    prisma.userSettings.findFirst({ select: { workflowDisabledGlobally: true } }),
  ]);
  const queue = await prisma.workflowQueueItem.findMany({
    where: { themeId: { in: repo.themeIds }, status: { in: ACTIVE_QUEUE_STATUSES } },
    select: { id: true, taskId: true, themeId: true, status: true },
  });
  const scope = input.scope;
  const key = JSON.stringify({
    themeId,
    role: input.role,
    order: input.order,
    skipIds: sorted(input.skipIds),
    globalActive: input.globalActive,
    successRate: input.successRate,
    cwd: input.cwd,
    opponents: [...input.opponents].sort((a, b) => a.taskId - b.taskId),
    // The running tasks are in-progress rows of this theme too: their
    // updatedAt is dropped for the same reason as the opponents' below.
    tasks: byId(tasks).map((t) => (opponentSet.has(t.id) ? { ...t, updatedAt: null } : t)),
    opponentRows: byId(opponentRows),
    plans: [...plans].sort((a, b) => a.taskId - b.taskId),
    dependencies: byId(dependencies),
    queue: byId(queue),
    repositoryThemes: sorted(repo.themeIds),
    limit: limit.limit,
    perTheme: perTheme.effective,
    workflowDisabledGlobally: settings?.workflowDisabledGlobally ?? false,
    scope: scope
      ? {
          openPrFiles: sorted(scope.openPrFiles),
          strict: scope.strict ?? false,
          ciWaitPrFiles: sorted(scope.ciWaitPrFiles ?? []),
          ciWaitUnknown: scope.ciWaitUnknown ?? false,
        }
      : null,
  });
  return { key, planTaskIds: new Set(plans.map((p) => p.taskId)) };
}
