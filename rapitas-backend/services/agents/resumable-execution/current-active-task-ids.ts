/**
 * Current Active Task IDs
 *
 * Resolves which task IDs currently have a LIVE execution (worker process or
 * main-process auto-run orchestrator), so callers can avoid double-counting a
 * task's stale `interrupted` row alongside its fresh running one, and reports
 * which source holds each counted ID since when. Not responsible for deciding
 * resumability — see resumable-execution-policy.ts.
 */
import { prisma } from '../../../config/database';
import { orchestrator } from '../../core/orchestrator-instance';

/** Where a counted ID was observed. */
export type ActiveExecutionSource = 'worker' | 'orchestrator' | 'runner' | 'ledger';

/** One counted ID and every source that holds it. */
export interface ActiveExecutionEntry {
  /** Positive: execution ID. Negative: `-taskId` of a task with no counted execution. */
  id: number;
  /** `registeredAt` is the oldest ISO time of that source, or null when it has none. */
  sources: Array<{ source: ActiveExecutionSource; registeredAt: string | null }>;
}

/** Point-in-time copy of what is counted as active. */
export interface ActiveExecutionSnapshot {
  collectedAt: string;
  entries: ActiveExecutionEntry[];
}

/** One observation of a source; `id` is an execution ID or, for registrations, a task ID. */
interface Observation {
  id: number;
  at?: Date | string | number;
}

/** The reads that differ between counting and diagnosing. */
interface Readers {
  worker: () => Promise<Observation[]>;
  runner: () => Observation[] | Promise<Observation[]>;
  ledger: () => Observation[] | Promise<Observation[]>;
}

interface WorkerManagerReads {
  getActiveExecutionIdsAsync?: () => Promise<number[]>;
  getActiveExecutionInfosAsync?: () => Promise<Array<{ executionId: number; startedAt?: string }>>;
}

/**
 * Union of execution IDs the worker subprocess and the main-process
 * auto-run orchestrator both consider currently active. Manual executions run
 * in the worker; auto-run/workflow executions run in the main process — a
 * task can only be considered "live" by checking both.
 *
 * The workflow runner registers an item as active before its agent has an execution
 * row, so a restart check that read only the lists above would see 0 while a phase was
 * starting. Such runner-only entries are added as the NEGATIVE task id (no execution id
 * exists yet; a negative never matches a real row), one per task, and only when no
 * live execution of that task is already counted.
 *
 * @returns Deduplicated list of currently active execution IDs / 現在アクティブな実行ID一覧
 */
export async function getCurrentActiveExecutionIds(): Promise<number[]> {
  const workerManager = orchestrator as unknown as WorkerManagerReads;
  const entries = await collectEntries({
    worker: async () => {
      const ids = workerManager.getActiveExecutionIdsAsync
        ? await workerManager.getActiveExecutionIdsAsync()
        : orchestrator.getActiveExecutions().map((e: { executionId: number }) => e.executionId);
      return ids.map((id) => ({ id }));
    },
    runner: async () => {
      const { WorkflowRunner } = await import('../../workflow/workflow-runner');
      return WorkflowRunner.getInstance()
        .getActiveTaskIds()
        .map((id) => ({ id }));
    },
    ledger: async () => {
      const { getLedgerTaskIds } =
        await import('../../scheduling/auto-restart-merged-code/execution-ledger');
      return getLedgerTaskIds().map((id) => ({ id }));
    },
  });
  return entries.map((entry) => entry.id);
}

/**
 * The same IDs getCurrentActiveExecutionIds counts, each with the sources that
 * hold it and since when. Reads only; releases and changes nothing.
 *
 * @returns Snapshot of the counted IDs / 数えているIDの写し
 * @throws {Error} When a source or the coverage query cannot be read, so that a
 *   failure is never mistaken for "nothing is counted" / 取得元か照会が読めない場合
 */
export async function getActiveExecutionDiagnostics(): Promise<ActiveExecutionSnapshot> {
  const collectedAt = new Date().toISOString();
  const workerManager = orchestrator as unknown as WorkerManagerReads;
  const entries = await collectEntries({
    worker: async () => {
      if (!workerManager.getActiveExecutionInfosAsync) {
        throw new Error('Worker execution infos are not readable');
      }
      const infos = await workerManager.getActiveExecutionInfosAsync();
      return infos.map((info) => ({ id: info.executionId, at: info.startedAt }));
    },
    runner: async () => {
      const { WorkflowRunner } = await import('../../workflow/workflow-runner');
      return WorkflowRunner.getInstance()
        .getActiveRegistrations()
        .map((r) => ({ id: r.taskId, at: r.startedAt }));
    },
    ledger: async () => {
      const { getLedgerRegistrations } =
        await import('../../scheduling/auto-restart-merged-code/execution-ledger');
      return getLedgerRegistrations().map((r) => ({ id: r.taskId, at: r.registeredAt }));
    },
  });
  return { collectedAt, entries };
}

/**
 * The one union both callers go through, so the count and the diagnostics cannot
 * drift apart: worker and orchestrator executions first, then the registrations of
 * tasks that none of those executions covers.
 */
async function collectEntries(readers: Readers): Promise<ActiveExecutionEntry[]> {
  const worker = await readers.worker();

  const { AgentOrchestrator } = await import('../agent-orchestrator');
  const main = AgentOrchestrator.getInstance(prisma)
    .getActiveAgentInfos()
    .map((i: { executionId: number; startedAt?: Date }) => ({
      id: i.executionId,
      at: i.startedAt,
    }));

  const executions = new Map<number, ActiveExecutionEntry>();
  addObservations(executions, 'worker', worker);
  addObservations(executions, 'orchestrator', main);

  // The ledger holds every advance, including direct ones that have no queue item.
  const registrations = new Map<number, ActiveExecutionEntry>();
  addObservations(registrations, 'runner', await readers.runner());
  addObservations(registrations, 'ledger', await readers.ledger());
  if (registrations.size === 0) return [...executions.values()];

  const covered = await getLiveTaskIdsForActiveExecutions([...executions.keys()]);
  const uncovered = [...registrations.values()]
    .filter((entry) => !covered.has(entry.id))
    .map((entry) => ({ ...entry, id: -entry.id }));
  return [...executions.values(), ...uncovered];
}

/** Merge one source into `entries`: one entry per ID, keeping the source's oldest time. */
function addObservations(
  entries: Map<number, ActiveExecutionEntry>,
  source: ActiveExecutionSource,
  observations: Observation[],
): void {
  for (const { id, at } of observations) {
    const entry = entries.get(id) ?? { id, sources: [] };
    entries.set(id, entry);
    const registeredAt = toIsoOrNull(at);
    const held = entry.sources.find((s) => s.source === source);
    if (!held) {
      entry.sources.push({ source, registeredAt });
    } else if (registeredAt && (!held.registeredAt || registeredAt < held.registeredAt)) {
      held.registeredAt = registeredAt;
    }
  }
}

/** A missing or unparsable time stays null — the ID must still be reported. */
function toIsoOrNull(at: Observation['at']): string | null {
  if (at === undefined || at === null) return null;
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Resolves task IDs that have at least one `running`/`waiting_for_input`
 * execution among the given (currently active) execution IDs. Deliberately
 * has no `take` limit — dedup correctness must not depend on a display page
 * size.
 *
 * @param activeExecutionIds - Execution IDs considered live / 現在アクティブな実行ID一覧
 * @returns Set of task IDs with a live execution / ライブ実行を持つタスクID集合
 */
export async function getLiveTaskIdsForActiveExecutions(
  activeExecutionIds: number[],
): Promise<Set<number>> {
  if (activeExecutionIds.length === 0) return new Set();

  const liveExecutions = await prisma.agentExecution.findMany({
    where: {
      status: { in: ['running', 'waiting_for_input'] },
      id: { in: activeExecutionIds },
    },
    select: { session: { select: { config: { select: { task: { select: { id: true } } } } } } },
  });

  const liveTaskIds = new Set<number>();
  for (const execution of liveExecutions) {
    const taskId = execution.session.config?.task?.id;
    if (taskId != null) liveTaskIds.add(taskId);
  }
  return liveTaskIds;
}
