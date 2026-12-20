/**
 * RestartSnapshot
 *
 * The execution count the restart checks use: a registration with no running
 * execution, no live CLI child and no publication for 30 minutes stops counting —
 * at once when the phase timeout abandoned its run. A publication with no registration
 * (the one a confirmed screen starts) counts too. Only the count is corrected — nothing is released or deleted, and `/health` keeps reporting
 * the raw number.
 */
import { createLogger } from '../../../config/logger';
import type { Prisma } from '../../../generated/prisma-postgres';
import type {
  ActiveExecutionEntry,
  ActiveExecutionSnapshot,
} from '../../agents/resumable-execution/current-active-task-ids';
import { getPublishingTaskIds } from '../../workflow/publish/publication-activity';
import { runAcrossAllWorkspaces } from '../../tenancy/workspace-context';
import { isAbandonedEntry, isPublicationRunning } from './abandoned/abandoned-run';
import { readLiveCliChildTaskIds } from './abandoned/live-cli-children';
import { getAbandonedAt } from './execution-ledger';

export { readLiveCliChildTaskIds };

/** How long a registration must stay without substance before it stops counting. */
export const SUBSTANCELESS_GRACE_MS = 30 * 60 * 1000;

const EXECUTION_SELECT = {
  id: true,
  status: true,
  session: { select: { config: { select: { taskId: true } } } },
} satisfies Prisma.AgentExecutionSelect;

interface ExecutionRow {
  id: number;
  status: string;
  session: { config: { taskId: number } | null };
}

/** The one read this module makes; nothing else of the client is used. */
interface RestartDb {
  agentExecution: {
    findMany(args: {
      where: Prisma.AgentExecutionWhereInput;
      select: typeof EXECUTION_SELECT;
    }): Promise<ExecutionRow[]>;
  };
}

/** Everything the reader observes, injectable for tests. */
export interface RestartSnapshotDeps {
  diagnose: () => Promise<ActiveExecutionSnapshot>;
  loadDb: () => Promise<RestartDb>;
  /** Task id of every live cli-agent child, null when its task cannot be determined. */
  listCliChildTaskIds: () => Array<number | null>;
  /** When the phase timeout abandoned the task, or null. */
  abandonedAt: (taskId: number) => number | null;
  /** Whether review / commit / push / PR work of the task is running. */
  isPublishing: (taskId: number) => boolean;
  /** Every task with a publication running, registered or not. */
  publishingTaskIds: () => number[];
  now: () => number;
  warn: (fields: Record<string, unknown>, message: string) => void;
}

interface DbSubstance {
  taskId: number | undefined;
  running: boolean;
}

interface Tracked {
  signature: string;
  /** When it was first seen without substance; null while it is not being timed. */
  since: number | null;
  warned: boolean;
}

/** 診断に含まれる登録を DB 上の実行と照合する。 */
async function observeDb(db: RestartDb, ids: number[]): Promise<Map<number, DbSubstance>> {
  const executionIds = ids.filter((id) => id > 0);
  const rows = executionIds.length
    ? await db.agentExecution.findMany({
        where: { id: { in: executionIds } } satisfies Prisma.AgentExecutionWhereInput,
        select: EXECUTION_SELECT,
      })
    : [];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const taskIdOf = (id: number) => (id < 0 ? -id : rowById.get(id)?.session.config?.taskId);

  const taskIds = [...new Set(ids.map(taskIdOf))].filter((id): id is number => id !== undefined);
  const liveTaskIds = new Set<number>();
  if (taskIds.length > 0) {
    // NOTE: A `running` queue item is deliberately not substance — an item only waiting for
    // another task stays `running`, and counting it kept a restart wait open (task 1780).
    const running = await db.agentExecution.findMany({
      where: {
        status: 'running',
        session: { config: { taskId: { in: taskIds } } },
      } satisfies Prisma.AgentExecutionWhereInput,
      select: EXECUTION_SELECT,
    });
    for (const row of running) {
      if (row.session.config) liveTaskIds.add(row.session.config.taskId);
    }
  }

  return new Map(
    ids.map((id) => {
      const taskId = taskIdOf(id);
      const running =
        rowById.get(id)?.status === 'running' || (taskId !== undefined && liveTaskIds.has(taskId));
      return [id, { taskId, running }];
    }),
  );
}

const signatureOf = (entry: ActiveExecutionEntry): string =>
  entry.sources
    .map(({ source, registeredAt }) => `${source}@${registeredAt}`)
    .sort()
    .join('|');

/**
 * Build one restart-count reader with its own timers.
 * Each check uses the state at the time of its last query for that source.
 * Later changes are counted on the next read.
 *
 * @param overrides - Dependencies to replace / 差し替える依存
 * @returns A reader that wraps a snapshot read and corrects `activeExecutions` / 件数を補正する読み取り関数
 */
export function createRestartSnapshotReader(overrides: Partial<RestartSnapshotDeps> = {}) {
  // Lazy imports: the database and orchestrator load only once something is counted.
  const deps: RestartSnapshotDeps = {
    diagnose: async () => {
      const { getActiveExecutionDiagnostics } =
        await import('../../agents/resumable-execution/current-active-task-ids');
      return getActiveExecutionDiagnostics();
    },
    loadDb: async () => {
      const { prisma } = await import('../../../config/database');
      return prisma as unknown as RestartDb;
    },
    listCliChildTaskIds: () => readLiveCliChildTaskIds(),
    abandonedAt: (taskId) => getAbandonedAt(taskId),
    isPublishing: isPublicationRunning,
    publishingTaskIds: getPublishingTaskIds,
    now: () => Date.now(),
    warn: (fields, message) => createLogger('restart-snapshot').warn(fields, message),
    ...overrides,
  };
  const tracked = new Map<number, Tracked>();
  let failing = false;

  const isAbandoned = (entry: ActiveExecutionEntry, taskId: number | undefined): boolean =>
    taskId !== undefined && isAbandonedEntry(entry, deps.abandonedAt(taskId));

  // NOTE: Synchronous on purpose — two concurrent reads must not interleave here.
  const countExcluded = (
    entries: ActiveExecutionEntry[],
    substance: Map<number, DbSubstance>,
    confirmed: Map<number, DbSubstance>,
    children: Array<number | null>,
  ): number => {
    const now = deps.now();
    const hasUnattributedChild = children.includes(null);
    const childTaskIds = new Set(children);
    const present = new Set(entries.map((e) => e.id));
    for (const id of tracked.keys()) if (!present.has(id)) tracked.delete(id);

    let excluded = 0;
    for (const entry of entries) {
      const signature = signatureOf(entry);
      let state = tracked.get(entry.id);
      if (state?.signature !== signature) {
        state = { signature, since: null, warned: false };
        tracked.set(entry.id, state);
      }
      const rechecked = confirmed.get(entry.id);
      const observed = rechecked ?? substance.get(entry.id);
      if (
        hasUnattributedChild ||
        observed?.running ||
        (observed?.taskId !== undefined &&
          (childTaskIds.has(observed.taskId) || deps.isPublishing(observed.taskId)))
      ) {
        state.since = null;
        continue;
      }
      state.since ??= now;
      if (!rechecked) continue;
      const abandoned = isAbandoned(entry, observed?.taskId);
      if (!abandoned && now - state.since < SUBSTANCELESS_GRACE_MS) continue;
      excluded += 1;
      if (!state.warned) {
        state.warned = true;
        deps.warn(
          { id: entry.id, sources: entry.sources, withoutSubstanceSince: state.since },
          abandoned
            ? '時間切れで打ち切った実行に実体が無いため再起動の判定で数えません（登録は残ります）'
            : '実体の無い実行の登録が30分続いたため再起動の判定で数えません（登録は残ります）',
        );
      }
    }
    return excluded;
  };

  const readRegistered = async <
    T extends { activeExecutions: number; activeExecutionsDegraded: boolean },
  >(
    readBase: () => Promise<T>,
  ): Promise<T> => {
    const base = await readBase();
    if (base.activeExecutionsDegraded) return base;
    if (base.activeExecutions === 0) {
      tracked.clear();
      return base;
    }
    return runAcrossAllWorkspaces(async () => {
      let entries: ActiveExecutionEntry[];
      let substance: Map<number, DbSubstance>;
      let confirmed: Map<number, DbSubstance>;
      let children: Array<number | null>;
      try {
        ({ entries } = await deps.diagnose());
        const db = await deps.loadDb();
        substance = await observeDb(
          db,
          entries.map(({ id }) => id),
        );
        // 計時中か放棄済みの登録を除外する前に、最初の照会中に実体が戻っていないか再照合する。
        const candidateIds = entries
          .filter((entry) => {
            const observed = substance.get(entry.id);
            if (observed?.running) return false;
            if (isAbandoned(entry, observed?.taskId)) return true;
            const state = tracked.get(entry.id);
            return state && state.since !== null && state.signature === signatureOf(entry);
          })
          .map(({ id }) => id);
        confirmed = candidateIds.length ? await observeDb(db, candidateIds) : new Map();
        // DB 照会中に起動した子も含めるため、判定と計時の直前に生存を確認する。
        children = deps.listCliChildTaskIds();
      } catch (error) {
        // Unreadable is not "nothing runs": keep the raw count and the timers.
        if (!failing) {
          failing = true;
          deps.warn({ err: error }, '実行の登録の実体を確認できないため、件数を補正しません');
        }
        return base;
      }
      failing = false;
      const excluded = countExcluded(entries, substance, confirmed, children);
      // The later diagnosis is the base, so a registration added between the reads still counts.
      return excluded === 0 ? base : { ...base, activeExecutions: entries.length - excluded };
    });
  };

  return async <T extends { activeExecutions: number; activeExecutionsDegraded: boolean }>(
    readBase: () => Promise<T>,
  ): Promise<T> => {
    const counted = await readRegistered(readBase);
    // NOTE: Read last, so a publication started during the queries is seen. The larger
    // number, not the sum: a registered task usually publishes under its registration.
    const publishing = deps.publishingTaskIds().length;
    return publishing > counted.activeExecutions
      ? { ...counted, activeExecutions: publishing }
      : counted;
  };
}

/** The reader shared by the automatic restart and the manual deploy. */
export const readRestartSnapshot = createRestartSnapshotReader();
