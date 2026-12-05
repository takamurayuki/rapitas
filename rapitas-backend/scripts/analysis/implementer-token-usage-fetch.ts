/**
 * Implementer Token Usage Fetch
 *
 * HTTP GET reads of the running backend with paging and completeness checks.
 * A partial read always throws: it must never be reported as a smaller count.
 */
import type { UsageRow } from './implementer-token-usage-aggregate';
import type { LogEntry } from './implementer-token-usage-classify';

/** The part of `fetch` this module needs; tests inject a stub. */
export type FetchLike = (
  url: string,
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface PromptRun {
  agentType: string;
  command: string | null;
}

const USAGE_FIELDS = [
  'id',
  'taskId',
  'themeId',
  'role',
  'agentType',
  'modelName',
  'claudeSessionId',
  'status',
  'createdAt',
  'startedAt',
  'completedAt',
  'llmCallCount',
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'toolProfile',
];
const USAGE_PAGE = 200;
const LOG_PAGE = 2000;
// GET /agent-metrics/:agentId returns at most this many runs per call.
const PROMPT_PAGE = 50;

async function getJson(url: string, fetchFn: FetchLike): Promise<unknown> {
  const response = await fetchFn(url);
  // NOTE: Only the path is reported — response bodies may carry prompts or logs.
  const path = new URL(url).pathname;
  if (!response.ok) throw new Error(`GET ${path} failed with HTTP ${response.status}`);
  return response.json();
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object') throw new Error(`${what}: not an object`);
  return value as Record<string, unknown>;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what}: not an array`);
  return value;
}

/** Body of an endpoint that answers `{ success: true, total, ... }`. */
async function getPage(url: string, fetchFn: FetchLike) {
  const path = new URL(url).pathname;
  const body = asObject(await getJson(url, fetchFn), path);
  if (body.success !== true || typeof body.total !== 'number') {
    throw new Error(`GET ${path}: unsuccessful response`);
  }
  return body as Record<string, unknown> & { total: number };
}

/**
 * Read every execution created inside the window.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param from - Window start (createdAt) / 開始
 * @param to - Window end (createdAt) / 終了
 * @param fetchFn - GET implementation / 取得関数
 * @returns All rows and the tool-record start time / 全行と記録開始時刻
 * @throws When a request fails or the read is incomplete / 取得が不完全な場合
 */
export async function fetchUsage(baseUrl: string, from: Date, to: Date, fetchFn: FetchLike) {
  const rows = new Map<number, UsageRow>();
  const query = `from=${from.toISOString()}&to=${to.toISOString()}&limit=${USAGE_PAGE}`;
  let afterId = 0;
  for (;;) {
    const url = `${baseUrl}/agent-metrics/execution-usage?${query}&afterId=${afterId}`;
    const body = await getPage(url, fetchFn);
    if (typeof body.recordingSince !== 'string') throw new Error('usage: recordingSince missing');
    for (const item of asArray(body.executions, 'usage executions')) {
      const execution = asObject(item, 'usage execution');
      const missing = USAGE_FIELDS.find((field) => execution[field] === undefined);
      if (missing) throw new Error(`usage: field ${missing} missing`);
      rows.set(execution.id as number, execution as unknown as UsageRow);
    }
    const next = body.nextAfterId;
    if (next === null) {
      if (rows.size !== body.total) {
        throw new Error(`usage: read ${rows.size} of ${body.total} executions`);
      }
      return { rows: [...rows.values()], recordingSince: body.recordingSince };
    }
    if (typeof next !== 'number' || next <= afterId) throw new Error('usage: cursor stalled');
    afterId = next;
  }
}

/**
 * Read the whole structured log of one execution.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param executionId - Execution id / 実行ID
 * @param fetchFn - GET implementation / 取得関数
 * @returns Every log entry / 全ログ
 * @throws When a request fails or a page is empty before `total` / 取得が不完全な場合
 */
export async function fetchLogs(baseUrl: string, executionId: number, fetchFn: FetchLike) {
  const entries: LogEntry[] = [];
  for (;;) {
    const url = `${baseUrl}/agents/executions/${executionId}/logs?limit=${LOG_PAGE}&offset=${entries.length}`;
    const body = await getPage(url, fetchFn);
    const page = asArray(body.logs, 'logs') as LogEntry[];
    entries.push(...page);
    if (entries.length >= body.total) return entries;
    if (page.length === 0) throw new Error(`logs: read ${entries.length} of ${body.total}`);
  }
}

/**
 * Read the stored prompts of runs that started inside the window, per agent
 * config, paging backwards with `endDate`.
 *
 * @param baseUrl - Backend origin / バックエンドの起点
 * @param from - Window start / 開始
 * @param to - Window end / 終了
 * @param fetchFn - GET implementation / 取得関数
 * @returns One entry per run / 実行ごとの指示文
 * @throws When a request fails or paging cannot advance / ページ送りが進まない場合
 */
export async function fetchPrompts(
  baseUrl: string,
  from: Date,
  to: Date,
  fetchFn: FetchLike,
): Promise<PromptRun[]> {
  const result: PromptRun[] = [];
  for (const item of asArray(await getJson(`${baseUrl}/agents/all`, fetchFn), 'agents')) {
    const agent = asObject(item, 'agent');
    const seen = new Set<number>();
    let endDate = to.toISOString();
    for (;;) {
      const url = `${baseUrl}/agent-metrics/${Number(agent.id)}?endDate=${encodeURIComponent(endDate)}`;
      // NOTE: This endpoint reports errors as `{ error }` with HTTP 200.
      const body = asObject(await getJson(url, fetchFn), 'agent metrics');
      const runs = asArray(body.recentExecutions, 'recentExecutions').map((r) =>
        asObject(r, 'run'),
      );
      const fresh = runs.filter((r) => !seen.has(r.id as number));
      let oldest = Infinity;
      for (const run of fresh) {
        seen.add(run.id as number);
        if (typeof run.startedAt !== 'string') continue;
        const started = Date.parse(run.startedAt);
        oldest = Math.min(oldest, started);
        if (started >= from.getTime() && started <= to.getTime()) {
          result.push({
            agentType: String(agent.agentType),
            command: typeof run.command === 'string' ? run.command : null,
          });
        }
      }
      if (runs.length < PROMPT_PAGE || oldest < from.getTime()) break;
      if (fresh.length === 0 || oldest === Infinity) throw new Error('prompts: paging stalled');
      endDate = new Date(oldest).toISOString();
    }
  }
  return result;
}
