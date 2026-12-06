/**
 * learning-effect fetch
 *
 * GET-only reads of the running backend for learning-effect-report.ts. Any
 * failed or partial read throws: it must never be reported as a smaller count.
 * Does not import Prisma or the database config on purpose.
 */
import type { RawTransition } from '../../../services/self-improvement/learning-effect/rejection-weekly';
import type { FetchLike } from '../implementer-token-usage-fetch';

export type { FetchLike };

const TIMEOUT_MS = 60_000;
const PAGE = 100;

export interface TaskRow {
  id: number;
  status: string;
  completedAt: string | null;
}

export interface KnowledgeRow {
  id: number;
  sourceType: string;
  sourceId: string | null;
  sourceRef: string | null;
  createdAt: string;
  forgettingStage: string;
  title: string;
}

/** `fetch` with a per-request timeout. */
export const timedFetch: FetchLike = (url) =>
  fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });

type Obj = Record<string, unknown>;

async function getJson(baseUrl: string, path: string, fetchFn: FetchLike): Promise<unknown> {
  const response = await fetchFn(`${baseUrl}${path}`);
  if (!response.ok) throw new Error(`GET ${path} failed with HTTP ${response.status}`);
  return response.json();
}

/**
 * Fail on rows without an id or a readable date, or listed twice: a date filter
 * would silently drop the former and count the latter twice.
 */
function checkRows(rows: ReadonlyArray<{ id?: unknown; createdAt?: unknown }>, path: string): void {
  const broken = rows.some(
    (r) =>
      typeof r?.id !== 'number' ||
      typeof r.createdAt !== 'string' ||
      Number.isNaN(Date.parse(r.createdAt)),
  );
  if (broken) throw new Error(`GET ${path}: row without id or createdAt`);
  if (new Set(rows.map((r) => r.id)).size !== rows.length) {
    throw new Error(`GET ${path}: duplicated row`);
  }
}

type TaskNode = TaskRow & { subtasks?: TaskNode[] };

/** Every task, following subtasks past the one level the list nests. */
async function fetchTasks(baseUrl: string, fetchFn: FetchLike): Promise<TaskRow[]> {
  const list = await getJson(baseUrl, '/tasks', fetchFn);
  if (!Array.isArray(list)) throw new Error('GET /tasks: not an array');
  const tasks = new Map<number, TaskRow>();
  const pending: number[] = [];
  const add = (t: TaskNode) => {
    if (typeof t?.id !== 'number') throw new Error('GET /tasks: task without id');
    tasks.set(t.id, { id: t.id, status: t.status, completedAt: t.completedAt });
  };
  const addChild = (t: TaskNode) => {
    if (!tasks.has(t.id)) pending.push(t.id);
    add(t);
  };
  for (const task of list as TaskNode[]) {
    add(task);
    task.subtasks?.forEach(addChild);
  }
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const detail = (await getJson(baseUrl, `/tasks/${id}`, fetchFn)) as TaskNode;
    // NOTE: This endpoint can answer an error body with HTTP 200.
    if (detail?.id !== id) throw new Error(`GET /tasks/${id}: unexpected body`);
    detail.subtasks?.forEach(addChild);
  }
  return [...tasks.values()];
}

async function fetchTransitions(baseUrl: string, taskId: number, fetchFn: FetchLike) {
  const path = `/workflow/tasks/${taskId}/transitions`;
  const body = (await getJson(baseUrl, path, fetchFn)) as Obj;
  const rows = body?.transitions;
  if (body?.success !== true || !Array.isArray(rows) || body.count !== rows.length) {
    throw new Error(`GET ${path}: unsuccessful or incomplete response`);
  }
  checkRows(rows as RawTransition[], path);
  return (rows as RawTransition[]).map((r) => ({ ...r, taskId }));
}

/** One page, which must hold exactly the rows its `total` says it should. */
async function knowledgePage(
  baseUrl: string,
  query: string,
  page: number,
  fetchFn: FetchLike,
): Promise<{ entries: KnowledgeRow[]; total: number }> {
  const path = `/knowledge?${query}&page=${page}&limit=${PAGE}`;
  const body = (await getJson(baseUrl, path, fetchFn)) as Obj;
  const { entries, total } = body ?? {};
  if (!Array.isArray(entries) || !Number.isInteger(total) || (total as number) < 0) {
    throw new Error(`GET ${path}: unsuccessful response`);
  }
  const expected = Math.max(0, Math.min(PAGE, (total as number) - (page - 1) * PAGE));
  if (entries.length !== expected) {
    throw new Error(`GET ${path}: ${entries.length} rows, expected ${expected} of ${total}`);
  }
  checkRows(entries as KnowledgeRow[], path);
  return { entries: entries as KnowledgeRow[], total: total as number };
}

/**
 * Page through a query until `done` says enough was read. No page may repeat a
 * row of an earlier page and `total` must stay the same: either means the list
 * moved while being read, so rows may be missing and nothing can be counted.
 */
async function readPages(
  baseUrl: string,
  query: string,
  fetchFn: FetchLike,
  done: (entries: KnowledgeRow[]) => boolean,
) {
  const rows = new Map<number, KnowledgeRow>();
  let expectedTotal: number | undefined;
  for (let page = 1; ; page++) {
    const { entries, total } = await knowledgePage(baseUrl, query, page, fetchFn);
    expectedTotal ??= total;
    if (total !== expectedTotal) {
      throw new Error(`knowledge ${query}: total changed while reading`);
    }
    if (entries.some((e) => rows.has(e.id))) {
      throw new Error(`knowledge ${query}: page ${page} repeats an earlier row`);
    }
    entries.forEach((e) => rows.set(e.id, e));
    if (page * PAGE >= total || done(entries)) {
      return { rows: [...rows.values()], total };
    }
  }
}

async function fetchBySource(baseUrl: string, sourceType: string, fetchFn: FetchLike) {
  const query = `sourceType=${sourceType}`;
  // Every page is read here, and knowledgePage plus the no-repeat check make the
  // row count equal `total`.
  return (await readPages(baseUrl, query, fetchFn, () => false)).rows;
}

/** Entries not compared one by one, existing before the as-of time. */
async function countOtherKnowledge(
  baseUrl: string,
  asOf: Date,
  individual: number,
  fetchFn: FetchLike,
) {
  // Newest first, so only the entries created after the as-of time are paged.
  const isOld = (e: KnowledgeRow) => new Date(e.createdAt) < asOf;
  const query = 'sortBy=createdAt&sortOrder=desc';
  const read = await readPages(baseUrl, query, fetchFn, (entries) => entries.some(isOld));
  const recent = read.rows.filter((e) => !isOld(e)).length;
  // `individual` entries are older than asOf, so they never overlap `recent`.
  const other = read.total - recent - individual;
  if (other < 0) throw new Error(`knowledge: total ${read.total} is below the rows read`);
  return other;
}

/**
 * Read everything the report needs, one request at a time.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param asOf - Knowledge created at or after this is not used / 基準時刻
 * @param fetchFn - GET implementation / 取得関数
 * @returns Tasks, transitions and knowledge / タスク・遷移・知識
 * @throws When any request fails or is incomplete / 取得が失敗または不完全な場合
 */
export async function fetchSnapshot(baseUrl: string, asOf: Date, fetchFn: FetchLike) {
  const tasks = await fetchTasks(baseUrl, fetchFn);
  const transitions: RawTransition[] = [];
  for (const task of tasks) {
    transitions.push(...(await fetchTransitions(baseUrl, task.id, fetchFn)));
  }
  const existing = async (sourceType: string) =>
    (await fetchBySource(baseUrl, sourceType, fetchFn))
      .filter((e) => new Date(e.createdAt) < asOf)
      .sort((a, b) => a.id - b.id);
  const supervisorLessons = await existing('supervisor_lesson');
  const playbooks = await existing('playbook');
  const individual = supervisorLessons.length + playbooks.length;
  const otherKnowledgeCount = await countOtherKnowledge(baseUrl, asOf, individual, fetchFn);
  return { tasks, transitions, supervisorLessons, playbooks, otherKnowledgeCount };
}
