/**
 * Workflow Handlers — Ask ラピ mid-run
 *
 * POST /workflow/tasks/:taskId/ask-rapi receives a running implementer's
 * question and returns at once; GET /workflow/tasks/:taskId/ask-rapi/:askId
 * reads where it stands (task 1605). Any failure answers `unavailable` with
 * `fallback: 'question_md'`, so the implementer writes question.md as before.
 * The service is imported lazily: loading the routes never opens the database.
 */
import { createLogger } from '../../../../config/logger';
import { isValidEntityId } from '../../../../utils/common/id-validation';
import type {
  AskRapiDeps,
  AskResponse,
} from '../../../../services/supervision/ask-rapi/ask-rapi-service';

const log = createLogger('routes:workflow:ask-rapi');

/** Minimal Elysia context the handlers need. */
interface AskContext {
  params: { taskId: string; askId?: string };
  body?: unknown;
  set: { status?: number | string };
}

type ErrorBody = { error: string };

/** Largest question body accepted, about the size of a question.md. */
export const MAX_QUESTION_CHARS = 32_000;

const ASK_ID_RE = /^[0-9a-f-]{8,64}$/i;

const service = () => import('../../../../services/supervision/ask-rapi/ask-rapi-service');

const UNAVAILABLE: AskResponse = {
  askId: '',
  status: 'unavailable',
  pollUrl: '',
  fallback: 'question_md',
};

/**
 * POST — receive one question.
 *
 * @param ctx - Elysia context. / コンテキスト
 * @param deps - Service replacements (tests). / 差し替え
 * @returns The ask's response, 400/404, or `unavailable` on failure. / 応答
 */
export async function handleAskRapi(
  ctx: AskContext,
  deps?: AskRapiDeps,
): Promise<AskResponse | ErrorBody> {
  if (!isValidEntityId(ctx.params.taskId)) {
    ctx.set.status = 400;
    return { error: 'taskId must be a positive integer' };
  }
  const taskId = Number(ctx.params.taskId);
  const question = (ctx.body as { question?: unknown } | null | undefined)?.question;
  if (typeof question !== 'string' || !question.trim()) {
    ctx.set.status = 400;
    return { error: 'question is required' };
  }
  if (question.length > MAX_QUESTION_CHARS) {
    ctx.set.status = 400;
    return { error: `question must be at most ${MAX_QUESTION_CHARS} characters` };
  }
  try {
    const started = await (await service()).startAsk(taskId, question, deps);
    if (!started) {
      ctx.set.status = 404;
      return { error: 'task not found' };
    }
    return started.response;
  } catch (err) {
    log.warn({ err, taskId }, '[ask-rapi] could not receive the question — question.md');
    return UNAVAILABLE;
  }
}

/**
 * GET — read one question as it stands.
 *
 * @param ctx - Elysia context. / コンテキスト
 * @param deps - Service replacements (tests). / 差し替え
 * @returns The ask's response, 400/404, or `unavailable` on failure. / 応答
 */
export async function handleAskRapiStatus(
  ctx: AskContext,
  deps?: AskRapiDeps,
): Promise<AskResponse | ErrorBody> {
  const askId = ctx.params.askId ?? '';
  if (!isValidEntityId(ctx.params.taskId) || !ASK_ID_RE.test(askId)) {
    ctx.set.status = 400;
    return { error: 'taskId and askId are required' };
  }
  const taskId = Number(ctx.params.taskId);
  try {
    const res = await (await service()).getAsk(taskId, askId, deps);
    if (!res) {
      ctx.set.status = 404;
      return { error: 'ask not found' };
    }
    return res;
  } catch (err) {
    log.warn({ err, taskId, askId }, '[ask-rapi] could not read the question — question.md');
    return UNAVAILABLE;
  }
}
