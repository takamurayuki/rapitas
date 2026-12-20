/**
 * screen-mock-store
 *
 * Reads and writes the transition rows of the screen-mock flow (#1913). The
 * writer throws on failure, unlike recordTransition, because a chosen mock or a
 * round that was not saved must stop the flow rather than look saved. Not
 * responsible for generating mocks or for judging answers.
 */
import { prisma } from '../../../config';
import { readQuestionMetadata } from '../question-kind-resolver';
import { readStoredComments, type MockComment } from './screen-mock-comments';
import {
  SCREEN_MOCK_CAUSES,
  readScreenMockMeta,
  type ScreenMockMeta,
} from './screen-mock-question';

/** One row to append. */
export interface StrictTransition {
  taskId: number;
  fromStatus: string;
  toStatus: string;
  actor: 'system' | 'user';
  cause: string;
  metadata: Record<string, unknown>;
}

/**
 * Append one transition and let a failed write throw.
 *
 * @param input - The row / 追記する行
 * @throws The database error when the row is not saved / 保存できなかった場合
 */
export async function writeTransitionStrict(input: StrictTransition): Promise<void> {
  await prisma.workflowTransition.create({
    data: {
      taskId: input.taskId,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      actor: input.actor,
      cause: input.cause,
      phase: 'research',
      metadata: JSON.stringify(input.metadata),
      invariantViolation: false,
      invariantMessage: null,
    },
  });
}

/**
 * Append one round of the mock question.
 *
 * @param taskId - Task / タスク
 * @param fromStatus - Status the row leaves / 遷移元
 * @param meta - The round's metadata / 回のメタデータ
 */
export async function recordRound(taskId: number, fromStatus: string, meta: ScreenMockMeta) {
  await writeTransitionStrict({
    taskId,
    fromStatus,
    toStatus: 'awaiting_question',
    actor: 'system',
    cause: SCREEN_MOCK_CAUSES.question,
    // NOTE: previousStatus lets the chosen answer resume at research_done, before the plan.
    metadata: { previousStatus: 'research_done', kind: 'execution_continuation', ...meta },
  });
}

async function latestPause(taskId: number) {
  return prisma.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true },
  });
}

/** Whether the task's newest pause is a screen-mock question. */
export async function isMockPending(taskId: number): Promise<boolean> {
  return (await latestPause(taskId))?.cause === SCREEN_MOCK_CAUSES.question;
}

/**
 * Whether a round is still the newest. A generation that finishes after the
 * person asked for another round must not write over it.
 *
 * @param taskId - Task / タスク
 * @param round - The round that finished / 終わった回
 * @returns True when no newer round or other question replaced it / 最新の回なら true
 */
export async function isCurrentRound(taskId: number, round: number): Promise<boolean> {
  const latest = await latestPause(taskId);
  if (latest?.cause !== SCREEN_MOCK_CAUSES.question) return false;
  return readScreenMockMeta(readQuestionMetadata(latest.metadata)).round === round;
}

/** Whether a mock was already chosen for the task. */
export async function alreadyChosen(taskId: number): Promise<boolean> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.chosen },
    select: { id: true },
  });
  return row !== null;
}

/** The mock a person chose, as saved by the answer step. */
export interface ChosenMock {
  round: number;
  mockId: string;
  summary: string;
  html: string;
  /** Every comment left on the mock up to the choice (#1965); empty for a plain choice. */
  comments: MockComment[];
  /** 'single' when the choice was made on a one-mock re-draw. */
  variant?: 'single';
}

/** Thrown when a mock was chosen but its record cannot be used. */
export class ChosenMockUnreadableError extends Error {
  constructor(taskId: number, reason: string) {
    super(`The chosen mock of task ${taskId} cannot be used: ${reason}`);
    this.name = 'ChosenMockUnreadableError';
  }
}

/**
 * Read the newest mock the person chose for the task.
 *
 * @param taskId - Task / タスク
 * @returns The chosen mock, or null when no mock was chosen / 選ばれた案。選ばれていなければ null
 * @throws {ChosenMockUnreadableError} When a choice is recorded but its row is unusable / 記録はあるが使えない場合
 * @throws The database error when the read fails / 読み出しに失敗した場合
 */
export async function readChosenMock(taskId: number): Promise<ChosenMock | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.chosen },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  if (!row) return null;
  const { html, summary, mockId, round, comments, variant } = readQuestionMetadata(row.metadata);
  // NOTE: A recorded choice that cannot be read must stop the flow. Treating it as "no
  // mock" would let the implementer build a screen the person never approved.
  if (typeof html !== 'string' || html.trim() === '') {
    throw new ChosenMockUnreadableError(taskId, 'html is missing or empty');
  }
  if (typeof round !== 'number' || typeof mockId !== 'string' || typeof summary !== 'string') {
    throw new ChosenMockUnreadableError(taskId, 'round, mockId or summary is missing');
  }
  return {
    round,
    mockId,
    summary,
    html,
    comments: readStoredComments(comments),
    ...(variant === 'single' ? { variant: 'single' as const } : {}),
  };
}

/**
 * The newest saved row of the three-mock question for a round, ready to be shown again.
 *
 * @param taskId - Task / タスク
 * @param round - The round whose three mocks are wanted / 取り出す回
 * @returns The row's metadata, or null when there is no ready three-mock row for that round / 該当する行のメタ
 * @throws The database error when the read fails / 読み出しに失敗した場合
 */
export async function readThreeMockRound(
  taskId: number,
  round: number,
): Promise<ScreenMockMeta | null> {
  const rows = await prisma.workflowTransition.findMany({
    where: { taskId, cause: SCREEN_MOCK_CAUSES.question },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { metadata: true },
  });
  for (const row of rows) {
    const meta = readScreenMockMeta(readQuestionMetadata(row.metadata));
    if (meta.round === round && meta.state === 'ready' && !meta.variant) return meta;
  }
  return null;
}

/**
 * The reason a person gave with 「直してほしい」, while it is still unanswered by a newer ask.
 *
 * @param taskId - Task / タスク
 * @returns The reason, or null when the newest result row is not a fix / 理由。直し待ちでなければ null
 */
export async function readLatestFixReason(taskId: number): Promise<string | null> {
  const row = await prisma.workflowTransition.findFirst({
    where: {
      taskId,
      cause: {
        in: [
          SCREEN_MOCK_CAUSES.resultQuestion,
          SCREEN_MOCK_CAUSES.resultConfirmed,
          SCREEN_MOCK_CAUSES.resultFix,
        ],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true },
  });
  if (row?.cause !== SCREEN_MOCK_CAUSES.resultFix) return null;
  const { reason } = readQuestionMetadata(row.metadata);
  return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
}

const locks = new Map<number, Promise<unknown>>();

/**
 * Run a step one at a time per task, so that checking a round and saving it
 * cannot be split by another round's save. All writers of the mock question run
 * in this one backend process (the HTTP save, the CLI epilogue and the answer).
 *
 * @param taskId - Task whose rounds are written / 回を書くタスク
 * @param fn - The check-and-save step / 確認と保存の処理
 * @returns What `fn` returns / fn の戻り値
 */
export async function withRoundLock<T>(taskId: number, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(taskId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(taskId, tail);
  try {
    return await run;
  } finally {
    if (locks.get(taskId) === tail) locks.delete(taskId);
  }
}
