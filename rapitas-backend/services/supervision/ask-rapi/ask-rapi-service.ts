/**
 * ask-rapi-service
 *
 * A running implementer asks ラピ a question without stopping (task 1605).
 * `startAsk` judges and records the question at once and, when ラピ may answer,
 * asks ラピ in the background under a deadline; `getAsk` reads the row as it
 * stands. The implementer continues only on `answered`; anything else (refusal,
 * deadline, ラピ unavailable, a failed write) sends it back to question.md as
 * before. ラピ decides only: no code, no state transition, no question file.
 * NOT responsible for the demotion of delegated kinds (decision d2).
 */
import { createHash, randomUUID } from 'node:crypto';
import { createLogger } from '../../../config/logger';
import { ASK_RAPI_KEY_PREFIX, type AskRapiRecord } from '../answer-records/answer-record-types';
import {
  ASK_RAPI_TIMEOUT_MS,
  checkRapiAnswer,
  judgeAskEligibility,
  toRecordQuestions,
  type RapiReply,
} from './ask-rapi-eligibility';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../workflow/question-options-parser';
import {
  expireIfDue,
  finalizeAsk,
  insertAsk,
  readAsk,
  type AskStoreHooks,
  type StoredAsk,
} from './ask-rapi-store';
import {
  pollUrlOf,
  readTaskState,
  recheckTaskState,
  toAskResponse,
  type AskRapiDb,
  type AskResponse,
  type AskStateDeps,
} from './ask-rapi-state';

export type { AskRapiDb, AskResponse } from './ask-rapi-state';

const log = createLogger('supervision:ask-rapi');

/** ラピ's reply with its decision text. */
export type RapiAnswerReply = RapiReply & { decisionText?: string };

/** Replacements; production uses the defaults. */
export interface AskRapiDeps extends AskStateDeps {
  db?: AskRapiDb;
  answer?: (input: {
    questionMarkdown: string;
    taskId: number;
    themeId: number | null;
  }) => Promise<RapiAnswerReply>;
  now?: () => Date;
  timeoutMs?: number;
  hooks?: AskStoreHooks;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function defaultDb(): Promise<AskRapiDb> {
  return (await import('../../../config/database')).prisma as unknown as AskRapiDb;
}

async function defaultAnswer(input: {
  questionMarkdown: string;
  taskId: number;
  themeId: number | null;
}): Promise<RapiAnswerReply> {
  const { answerQuestionWithEvidence } = await import('../../assistant/evidence/answer-question');
  // Same knowledge switch as the delegated answer (withKnowledge).
  return answerQuestionWithEvidence({ ...input, useKnowledge: true });
}

/** Ask ラピ under the deadline and settle the row; never throws. */
async function settle(
  db: AskRapiDb,
  ask: StoredAsk,
  block: ParsedQuestionBlock,
  content: string,
  themeId: number | null,
  deps: AskRapiDeps,
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const deadlineAt = new Date(ask.record.deadlineAt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        Math.max(0, deadlineAt.getTime() - now().getTime()),
      );
    });
    const reply = await Promise.race([
      (deps.answer ?? defaultAnswer)({
        questionMarkdown: content,
        taskId: ask.record.taskId,
        themeId,
      }).catch((err): RapiAnswerReply => {
        log.warn({ err, taskId: ask.record.taskId }, '[ask-rapi] ラピ failed — unavailable');
        return { outcome: 'escalate', reason: 'model_unavailable', selections: [] };
      }),
      timeout,
    ]);
    if (reply === 'timeout') {
      // A late answer is dropped: the implementer may already be writing question.md.
      await finalizeAsk(db, ask, 'refused', {
        outcome: 'timed_out',
        reason: 'deadline_passed',
        finishedAt: now().toISOString(),
      });
      return;
    }
    const verdict = checkRapiAnswer({
      block,
      reply,
      recheck: await recheckTaskState(db, ask, content, deps),
      now: now(),
      deadlineAt,
    });
    const finishedAt = now().toISOString();
    if (verdict.ok) {
      await finalizeAsk(db, ask, 'executed', {
        outcome: 'answered',
        reason: null,
        finishedAt,
        questions: toRecordQuestions(block, verdict.selections),
        answerText: reply.decisionText ?? null,
        matchedRecommendation: verdict.matchedRecommendation,
      });
    } else {
      await finalizeAsk(db, ask, 'refused', {
        outcome: verdict.outcome,
        reason: verdict.reason,
        finishedAt,
        answerText: reply.decisionText ?? null,
      });
    }
  } catch (err) {
    // The row stays pending and becomes timed_out at its deadline (expireIfDue).
    log.warn({ err, taskId: ask.record.taskId }, '[ask-rapi] could not settle the question');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Receive one mid-run question.
 *
 * @param taskId - Task the implementer runs. / タスク
 * @param content - The question, written as a question.md. / 質問
 * @param deps - Replacements. / 差し替え
 * @returns The response and the background settlement, or null when the task is missing. / 応答と裏の処理
 * @throws When the last transition cannot be read; the caller answers `unavailable`. / 遷移を読めないとき
 */
export async function startAsk(
  taskId: number,
  content: string,
  deps: AskRapiDeps = {},
): Promise<{ response: AskResponse; settled: Promise<void> } | null> {
  const db = deps.db ?? (await defaultDb());
  const now = (deps.now ?? (() => new Date()))();
  // An unreadable state is still recorded as a refusal (AC4); ラピ is not asked.
  const state = await readTaskState(db, taskId, deps).catch((err) => {
    log.warn({ err, taskId }, '[ask-rapi] could not read the task state — refusing');
    return 'unreadable' as const;
  });
  if (state === null) return null;
  const known = state === 'unreadable' ? null : state;
  const executionId = known?.runningExecutionId ?? null;
  const last = known
    ? await db.workflowTransition.findFirst({
        where: { taskId },
        orderBy: { id: 'desc' },
        select: { id: true },
      })
    : null;
  const askId = randomUUID();
  const block = parseQuestionOptionsBlock(content);
  const done = Promise.resolve();
  // A holder, not a let: the builder runs inside the transaction callback.
  const accepted: { block: ParsedQuestionBlock | null } = { block: null };
  let stored: { created: boolean; ask: StoredAsk };
  try {
    stored = await insertAsk(
      db,
      {
        taskId,
        executionId,
        questionSha256: sha256(content),
        build: (askCount) => {
          const verdict = known
            ? judgeAskEligibility({ ...known, content, askCount })
            : ({ ok: false, reason: 'state_unreadable', category: null } as const);
          accepted.block = verdict.ok ? verdict.block : null;
          const record: AskRapiRecord = {
            version: 1,
            kind: 'ask_rapi',
            key: `${ASK_RAPI_KEY_PREFIX}${askId}`,
            taskId,
            executionId,
            askIndex: askCount + 1,
            askedAt: now.toISOString(),
            deadlineAt: new Date(
              now.getTime() + (deps.timeoutMs ?? ASK_RAPI_TIMEOUT_MS),
            ).toISOString(),
            finishedAt: verdict.ok ? null : now.toISOString(),
            questionSha256: sha256(content),
            questionKind: block?.kind ?? null,
            category: verdict.category,
            questions: block ? toRecordQuestions(block) : null,
            outcome: verdict.ok ? 'pending' : 'refused',
            reason: verdict.ok ? null : verdict.reason,
            answeredBy: 'rapi',
            answerText: null,
            matchedRecommendation: null,
            lastTransitionIdAtAsk: last?.id ?? null,
          };
          return { status: verdict.ok ? 'proposed' : 'refused', record };
        },
      },
      deps.hooks,
    );
  } catch (err) {
    // No record, no answer: AC4 keeps every answer recorded.
    log.warn({ err, taskId }, '[ask-rapi] could not record the question — question.md');
    return {
      response: {
        askId,
        status: 'unavailable',
        pollUrl: pollUrlOf(taskId, askId),
        fallback: 'question_md',
        reason: 'record_failed',
      },
      settled: done,
    };
  }
  if (!stored.created) {
    return { response: toAskResponse(await expireIfDue(db, stored.ask, now)), settled: done };
  }
  const settled = accepted.block
    ? settle(db, stored.ask, accepted.block, content, known?.themeId ?? null, deps)
    : done;
  return { response: toAskResponse(stored.ask), settled };
}

/**
 * Read one question as it stands; a pending one past its deadline becomes `timed_out`.
 *
 * @param taskId - Task the ask must belong to. / タスク
 * @param askId - Ask id. / 質問ID
 * @param deps - Replacements. / 差し替え
 * @returns The response, or null when the task has no such ask. / 応答
 */
export async function getAsk(
  taskId: number,
  askId: string,
  deps: AskRapiDeps = {},
): Promise<AskResponse | null> {
  const db = deps.db ?? (await defaultDb());
  const ask = await readAsk(db, taskId, askId);
  if (!ask) return null;
  return toAskResponse(await expireIfDue(db, ask, (deps.now ?? (() => new Date()))()));
}
