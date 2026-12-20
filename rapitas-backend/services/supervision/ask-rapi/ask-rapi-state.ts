/**
 * ask-rapi-state
 *
 * What a mid-run question to ラピ (task 1605) is judged against, read from the
 * DB: the task's status and exclusions, its theme's auto-run, whether it is
 * being stopped, its running execution and that execution's role, and the
 * delegated kinds that are active. Also the response the implementer receives for a stored ask. Split
 * out of ask-rapi-service.ts (300-line limit); NOT responsible for writing.
 */
import { createLogger } from '../../../config/logger';
import { isThemeHeldForDelegation } from '../../workflow/delegated-answer-theme-gate';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
import {
  ASK_RAPI_KEY_PREFIX,
  type AskRapiOutcome,
  type AskRapiReason,
} from '../answer-records/answer-record-types';
import {
  readEnabledKinds,
  readLatestStates,
  type DelegationStateDb,
} from '../delegation/delegation-policy';
import { judgeAskEligibility, type AskEligibilityInput } from './ask-rapi-eligibility';
import type { AskRapiStoreDb, StoredAsk } from './ask-rapi-store';
import { taskExecutionFilter } from '../../workflow/auto-run/task-execution-sessions';

const log = createLogger('supervision:ask-rapi');

/** Tables read beyond the store. */
export interface AskRapiDb extends AskRapiStoreDb {
  task: {
    findUnique(args: unknown): Promise<{
      id: number;
      themeId: number | null;
      workflowStatus: string | null;
      autoRunExcluded: boolean;
    } | null>;
  };
  themeAutoRun: { findFirst(args: unknown): Promise<{ enabled: boolean; status: string } | null> };
  agentExecution: {
    findFirst(args: unknown): Promise<{
      id: number;
      status: string;
      session?: { mode: string | null } | null;
    } | null>;
  };
  workflowTransition: { findFirst(args: unknown): Promise<{ id: number } | null> };
}

/** Replacements of the state read. */
export interface AskStateDeps {
  /** Start-up setting; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Whether the task's latest execution was stopped; failure counts as stopping. */
  isStopping?: (taskId: number) => Promise<boolean>;
}

/** The task's state, in the shape the eligibility check takes. */
export type TaskState = Pick<
  AskEligibilityInput,
  'activeKinds' | 'task' | 'runningExecutionId' | 'runningExecutionRole'
> & {
  themeId: number | null;
};

/** What the implementer receives. */
export interface AskResponse {
  askId: string;
  status: AskRapiOutcome;
  pollUrl: string;
  /** `continue` only for an answer; otherwise write question.md as before. */
  fallback: 'continue' | 'question_md';
  answer?: { selections: Array<{ questionId: string; selectedKey: string }>; text: string | null };
  reason?: AskRapiReason;
}

/**
 * Where the implementer polls one ask.
 *
 * @param taskId - Task id. / タスク
 * @param askId - Ask id. / 質問ID
 * @returns Path of the GET. / GET のパス
 */
export const pollUrlOf = (taskId: number, askId: string) =>
  `/workflow/tasks/${taskId}/ask-rapi/${askId}`;

async function defaultIsStopping(taskId: number): Promise<boolean> {
  return (await import('../../workflow/publication-cancellation-guard')).isLatestExecutionCancelled(
    taskId,
  );
}

/**
 * Read the task's state; null when the task does not exist.
 *
 * @param db - Prisma client. / クライアント
 * @param taskId - Task id. / タスク
 * @param deps - Replacements. / 差し替え
 * @returns The state, or null. / 状態
 * @throws When the task, the state rows or the executions cannot be read. / 読めないとき
 */
export async function readTaskState(
  db: AskRapiDb,
  taskId: number,
  deps: AskStateDeps,
): Promise<TaskState | null> {
  const task = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, themeId: true, workflowStatus: true, autoRunExcluded: true },
  });
  if (!task) return null;
  const enabled = readEnabledKinds(deps.env);
  const latest = await readLatestStates(db as unknown as DelegationStateDb);
  const activeKinds = new Set<string>(
    enabled.filter((k) => latest.get(k)?.state.state === 'active'),
  );
  let themePaused = false;
  if (task.themeId !== null) {
    try {
      const run = await db.themeAutoRun.findFirst({
        where: { themeId: task.themeId },
        select: { enabled: true, status: true },
      });
      themePaused = isThemeHeldForDelegation(run);
    } catch {
      // Unreadable counts as held, as in delegation-pass.ts.
      themePaused = true;
    }
  }
  const stopping = await (deps.isStopping ?? defaultIsStopping)(taskId).catch(() => true);
  // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
  const ofTask = await taskExecutionFilter(db, taskId);
  const latestRun = ofTask
    ? await db.agentExecution.findFirst({
        where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, status: true, session: { select: { mode: true } } },
      })
    : null;
  const running = latestRun?.status === 'running' ? latestRun : null;
  return {
    themeId: task.themeId,
    activeKinds,
    task: {
      workflowStatus: task.workflowStatus,
      autoRunExcluded: task.autoRunExcluded,
      themePaused,
      stopping,
    },
    runningExecutionId: running?.id ?? null,
    runningExecutionRole: running?.session?.mode ?? null,
  };
}

/**
 * Re-read the state just before settling: why the task or the kind no longer
 * allows the answer, or null when unchanged. A failed read refuses.
 *
 * @param db - Prisma client. / クライアント
 * @param ask - The pending ask. / 未確定の記録
 * @param content - The question. / 質問
 * @param deps - Replacements. / 差し替え
 * @returns The refusal reason, or null. / 断る理由
 */
export async function recheckTaskState(
  db: AskRapiDb,
  ask: StoredAsk,
  content: string,
  deps: AskStateDeps,
): Promise<AskRapiReason | null> {
  try {
    const state = await readTaskState(db, ask.record.taskId, deps);
    if (!state || state.runningExecutionId !== ask.record.executionId) return 'task_state_changed';
    const v = judgeAskEligibility({ ...state, content, askCount: 0 });
    if (v.ok) return null;
    return v.reason === 'kind_disabled' ? 'kind_disabled' : 'task_state_changed';
  } catch (err) {
    log.warn({ err, taskId: ask.record.taskId }, '[ask-rapi] re-check failed — not answering');
    return 'task_state_changed';
  }
}

/**
 * The response for a stored ask; the answer only ever comes from an `answered` row.
 *
 * @param ask - Stored ask. / 記録
 * @returns Response to the implementer. / 担当への応答
 */
export function toAskResponse(ask: StoredAsk): AskResponse {
  const { record } = ask;
  const askId = record.key.slice(ASK_RAPI_KEY_PREFIX.length);
  const answered = record.outcome === 'answered';
  return {
    askId,
    status: record.outcome,
    pollUrl: pollUrlOf(record.taskId, askId),
    fallback: answered ? 'continue' : 'question_md',
    ...(answered
      ? {
          answer: {
            selections: (record.questions ?? []).map((q) => ({
              questionId: q.id,
              selectedKey: q.selectedKey ?? '',
            })),
            text: record.answerText,
          },
        }
      : {}),
    ...(record.reason ? { reason: record.reason } : {}),
  };
}
