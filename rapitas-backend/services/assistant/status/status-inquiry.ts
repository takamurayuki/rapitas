/**
 * StatusInquiry
 *
 * ラピ asking what a task's running agent is doing (task 1771): the answer is
 * taken from the agent's latest log rows with no model in the path, and every
 * conversation is stored as an answer record of 1603 under a `status:` key.
 * Not responsible for talking to the agent — nothing here sends to or stops it.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
import { NOT_TOOL_USAGE } from '../../agents/tool-usage-log';
import { maskStringValue } from '../../observability/decision-trace/mask';
import { ANSWER_RECORD_CAPABILITY } from '../../supervision/answer-records/answer-record-types';
import { FETCH_FAILED, hhmm, type StatusSection } from './status-sections';
import {
  STATUS_LOG_ROWS,
  type RunningAgent,
  type StatusInquiryRecord,
  type StatusSource,
} from './status-source';
import { taskExecutionFilter } from '../../workflow/auto-run/task-execution-sessions';

const log = createLogger('assistant:status-inquiry');

/** How long the read of the agent's state may take. */
export const STATUS_INQUIRY_TIMEOUT_MS = 10_000;
const STATUS_MAX_LINES = 8;
const STATUS_MAX_LINE_CHARS = 200;
const KEY_PREFIX = 'status:';
// The key is written first in argumentsJson, so a prefix match finds these rows.
const ARGS_PREFIX = `{"key":"${KEY_PREFIX}`;

const NO_AGENT_LINE = 'いま動いている担当はいません';
const SOURCE_NOTE = '出力から抜き出したもので、担当の説明ではありません';
const TIMEOUT_NOTE = '時間内に担当の状況を読めませんでした';
const ROLE_LABELS: Record<string, string> = {
  researcher: '調査',
  planner: '計画',
  implementer: '実装',
  verifier: '検証',
};
const OPERATION_RE = /^\[(Tool: |Command\] )/;
const FAILURE_RE = /^\[(Tool Error|System Error|Result: failed)/;

// Cut by code point so a surrogate pair is never split.
const clip = (line: string) => Array.from(line).slice(0, STATUS_MAX_LINE_CHARS).join('');

/**
 * The lines shown for a running agent.
 *
 * @param agent - The execution and its latest log rows. / 実行と直近のログ
 * @param now - Clock. / 現在時刻
 * @returns Masked, length-limited lines. / 伏せ字と上限を適用した行
 */
export function summarizeAgent(agent: RunningAgent, now: Date): string[] {
  const role = agent.role?.replace(/^workflow-/, '');
  const head = `担当: ${role ? (ROLE_LABELS[role] ?? role) : '役割不明'}（実行 #${agent.executionId}、開始 ${agent.startedAt ? hhmm(agent.startedAt) : '不明'}）`;
  const joined = agent.chunks.map((c) => c.text).join('');
  const last = agent.chunks[agent.chunks.length - 1];
  if (!last || !joined.trim()) return [head, '出力はまだありません'];

  // NOTE: mask the whole window BEFORE splitting and cutting; a cut secret no
  // longer matches its pattern and would be shown in part.
  const split = maskStringValue(joined).masked.split(/\r?\n/);
  // A full window may start mid-line, where the masking cannot see the start.
  const lines = (agent.chunks.length >= STATUS_LOG_ROWS ? split.slice(1) : split)
    .map((l) => l.trimEnd())
    .filter((l) => l !== '');
  const minutes = Math.max(0, Math.floor((now.getTime() - last.at.getTime()) / 60_000));
  const when = `最後の出力: ${hhmm(last.at)}（${minutes}分前）`;
  if (lines.length === 0) return [head, when, '直近の出力に表示できる行はありません'];

  const operation = [...lines].reverse().find((l) => OPERATION_RE.test(l));
  const failure = [...lines].reverse().find((l) => FAILURE_RE.test(l));
  return [
    head,
    when,
    ...(operation ? [`直近の操作: ${clip(operation)}`] : []),
    failure ? `直近の失敗: ${clip(failure)}` : '直近の出力に失敗の目印はありません',
    '直近の出力:',
    ...lines.slice(-STATUS_MAX_LINES).map((l) => `  ${clip(l)}`),
  ];
}

type Read = { timedOut: true } | { timedOut: false; agent: RunningAgent | null };

/** Read the running agent, giving up after `timeoutMs`; a late result is dropped. */
async function readWithDeadline(
  source: StatusSource,
  taskId: number,
  timeoutMs: number,
): Promise<Read> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<Read>([
      // Through then() so a synchronous throw rejects like any failed read.
      Promise.resolve()
        .then(() => source.readRunningAgent(taskId))
        .then((agent) => ({ timedOut: false as const, agent })),
      new Promise<Read>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask what a task's agent is doing and record the conversation.
 *
 * @param source - Where to read from and record to. / 読み取り元と記録先
 * @param input - The task and the sentence asked. / タスクと問い
 * @param options - Deadline of the read. / 読み取りの期限
 * @returns The section body. / 節の中身
 * @throws When the conversation cannot be recorded; no summary is returned then. / 記録できないとき
 */
export async function inquireStatus(
  source: StatusSource,
  input: { taskId: number; question: string },
  options: { timeoutMs?: number } = {},
): Promise<Omit<StatusSection, 'key'>> {
  const askedAt = source.now().toISOString();
  let agent: RunningAgent | null = null;
  let outcome: StatusInquiryRecord['outcome'] = 'refused';
  let reason: StatusInquiryRecord['reason'] = null;
  let body: Omit<StatusSection, 'key'> = { lines: [FETCH_FAILED], failed: true };
  try {
    const read = await readWithDeadline(
      source,
      input.taskId,
      options.timeoutMs ?? STATUS_INQUIRY_TIMEOUT_MS,
    );
    if (read.timedOut) {
      outcome = 'timed_out';
      reason = 'deadline_passed';
      body = { ...body, notes: [TIMEOUT_NOTE] };
    } else if (!read.agent) {
      reason = 'no_running_agent';
      body = { lines: [NO_AGENT_LINE] };
    } else {
      agent = read.agent;
      body = { lines: summarizeAgent(agent, source.now()), notes: [SOURCE_NOTE] };
      outcome = 'answered';
    }
  } catch (err) {
    log.warn({ err, taskId: input.taskId }, '[status-inquiry] agent state could not be read');
    reason = 'read_failed';
  }
  try {
    await source.recordStatusInquiry({
      version: 1,
      kind: 'status_inquiry',
      key: `${KEY_PREFIX}${randomUUID()}`,
      taskId: input.taskId,
      executionId: agent?.executionId ?? null,
      role: agent?.role ?? null,
      question: maskStringValue(input.question).masked,
      answeredBy: 'rapi',
      outcome,
      reason,
      answerLines: body.lines,
      askedAt,
      finishedAt: source.now().toISOString(),
    });
  } catch (err) {
    log.warn({ err, taskId: input.taskId }, '[status-inquiry] not recorded — answer withheld');
    throw err;
  }
  return body;
}

/**
 * The task's running execution with its newest log rows. Reads only.
 *
 * @param db - Prisma client. / クライアント
 * @param taskId - Task. / タスク
 * @returns The running agent, or null when the latest execution is not running. / 実行中の担当
 * @throws When the executions or logs cannot be read. / 読めないとき
 */
export async function loadRunningAgent(
  db: Pick<PrismaClient, 'agentExecution' | 'agentExecutionLog'>,
  taskId: number,
): Promise<RunningAgent | null> {
  // Same definition of "running" as ask-rapi-state.ts.
  const ofTask = await taskExecutionFilter(db, taskId);
  if (!ofTask) return null;
  const latest = await db.agentExecution.findFirst({
    where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, status: true, startedAt: true, session: { select: { mode: true } } },
  });
  if (latest?.status !== 'running') return null;
  const rows = await db.agentExecutionLog.findMany({
    where: { executionId: latest.id, ...NOT_TOOL_USAGE },
    orderBy: { sequenceNumber: 'desc' },
    take: STATUS_LOG_ROWS,
    select: { logChunk: true, timestamp: true },
  });
  return {
    executionId: latest.id,
    role: latest.session.mode,
    startedAt: latest.startedAt,
    chunks: rows.reverse().map((r) => ({ text: r.logChunk, at: r.timestamp })),
  };
}

/**
 * Store one conversation as an answer record.
 *
 * @param db - Prisma client. / クライアント
 * @param record - The conversation. / 会話の記録
 * @throws When the row cannot be written. / 書けないとき
 */
export async function saveStatusInquiry(
  db: Pick<PrismaClient, 'assistantAction'>,
  record: StatusInquiryRecord,
): Promise<void> {
  await db.assistantAction.create({
    data: {
      capabilityId: ANSWER_RECORD_CAPABILITY,
      status: record.outcome === 'answered' ? 'executed' : 'refused',
      taskId: record.taskId,
      argumentsJson: JSON.stringify({ key: record.key }),
      resultJson: JSON.stringify(record),
      createdAt: new Date(record.askedAt),
    },
  });
}

function parseInquiry(resultJson: string | null): StatusInquiryRecord | null {
  try {
    const record = JSON.parse(resultJson ?? '') as StatusInquiryRecord;
    return record?.kind === 'status_inquiry' &&
      record.key?.startsWith(KEY_PREFIX) &&
      Array.isArray(record.answerLines)
      ? record
      : null;
  } catch {
    return null;
  }
}

/**
 * Every status conversation of a task, oldest first.
 *
 * @param db - Prisma client. / クライアント
 * @param taskId - Task. / タスク
 * @returns Readable records, and how many rows could not be read. / 記録と読めなかった件数
 * @throws When the rows cannot be read. / 読めないとき
 */
export async function readStatusInquiries(
  db: Pick<PrismaClient, 'assistantAction'>,
  taskId: number,
): Promise<{ inquiries: StatusInquiryRecord[]; unreadable: number }> {
  const rows = await db.assistantAction.findMany({
    where: {
      capabilityId: ANSWER_RECORD_CAPABILITY,
      taskId,
      argumentsJson: { startsWith: ARGS_PREFIX },
    },
    select: { resultJson: true },
    orderBy: { id: 'asc' },
  });
  const inquiries = rows
    .map((r) => parseInquiry(r.resultJson))
    .filter((r): r is StatusInquiryRecord => r !== null);
  return { inquiries, unreadable: rows.length - inquiries.length };
}
