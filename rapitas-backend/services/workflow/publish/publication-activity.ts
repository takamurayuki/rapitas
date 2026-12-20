/**
 * publication-activity
 *
 * In-memory record of which publication work (re-verification, commit, push, PR
 * creation) is running, and which of it belongs to a run the phase timeout has
 * abandoned. Not responsible for stopping anything: the publication boundaries
 * read the mark and withhold their next step.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface ActivityNode {
  taskId: number;
  abandoned: boolean;
  /** The run or publication this one was started from. */
  parent: ActivityNode | null;
}

/** One phase run: everything started inside `run` is abandoned together. */
export interface RunScope {
  run<T>(fn: () => T): T;
  abandon(): void;
}

const storage = new AsyncLocalStorage<ActivityNode>();
const publications = new Set<ActivityNode>();

/**
 * Create the scope of one phase run. It never has a parent, so a retry started
 * from an abandoned chain does not inherit that chain's mark.
 *
 * @param taskId - Task the run advances / 進めるタスクID
 * @returns The scope / 実行スコープ
 */
export function createRunScope(taskId: number): RunScope {
  const node: ActivityNode = { taskId, abandoned: false, parent: null };
  return {
    run: (fn) => storage.run(node, fn),
    abandon: () => {
      node.abandoned = true;
    },
  };
}

/**
 * Run publication work while recording that it is in progress. `fn` starts
 * synchronously, and the record is removed when it settles.
 *
 * @param taskId - Task being published / 公開対象タスクID
 * @param fn - The publication work / 公開処理
 * @returns Whatever `fn` resolves to / `fn` の結果
 */
export function trackPublication<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const node: ActivityNode = { taskId, abandoned: false, parent: storage.getStore() ?? null };
  publications.add(node);
  let started: Promise<T>;
  try {
    started = storage.run(node, fn);
  } catch (error) {
    publications.delete(node);
    throw error;
  }
  return started.finally(() => publications.delete(node));
}

/**
 * Mark every publication of the task that is running right now as abandoned.
 *
 * @param taskId - Task whose run timed out / 時間切れになったタスクID
 */
export function abandonPublications(taskId: number): void {
  for (const node of publications) if (node.taskId === taskId) node.abandoned = true;
}

/**
 * @param taskId - Task to check / 対象タスクID
 * @returns True while any publication of the task is running / 公開処理中なら true
 */
export function hasTrackedPublication(taskId: number): boolean {
  return [...publications].some((node) => node.taskId === taskId);
}

/**
 * @returns Tasks with any publication running right now / 公開処理中のタスクID
 */
export function getPublishingTaskIds(): number[] {
  return [...new Set([...publications].map((node) => node.taskId))];
}

// A publication counts as abandoned when it or what it was started from is marked.
function chainAbandoned(from: ActivityNode | null, taskId: number): boolean {
  for (let node = from; node; node = node.parent) {
    if (node.taskId === taskId && node.abandoned) return true;
  }
  return false;
}

/**
 * @param taskId - Task to check / 対象タスクID
 * @returns True while a publication nobody abandoned is running / 放棄されていない公開が実行中
 */
export function hasUnabandonedPublication(taskId: number): boolean {
  return [...publications].some((node) => node.taskId === taskId && !chainAbandoned(node, taskId));
}

/**
 * Whether the calling code runs on behalf of an abandoned run or publication of
 * this task. Other tasks in the chain are ignored.
 *
 * @param taskId - Task about to be published / これから公開するタスクID
 * @returns True when the caller was abandoned / 放棄済みの処理なら true
 */
export function isCurrentPublicationAbandoned(taskId: number): boolean {
  return chainAbandoned(storage.getStore() ?? null, taskId);
}

/** Forget every running publication (tests). */
export function resetPublicationActivity(): void {
  publications.clear();
}
