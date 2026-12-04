/**
 * Assistant Status Routes
 *
 * The supervisor's questions and the two proposals ラピ prepares for a person
 * to confirm:
 *
 * - `POST /assistant/status` answers what is running, why a task is stopped,
 *   which questions wait, whether bounces went down and how CI is doing.
 * - `POST /assistant/reply-draft` reads "<id> の質問に A で答えて" into a card.
 * - `POST /assistant/operate-draft` reads "止めて", "枠を空けて" and "依存させて"
 *   into a card that lists what changes and what is lost.
 *
 * All three read and write only their own audit row, except that a numbered
 * status question also records the conversation about that task's running agent
 * (services/assistant/status/status-inquiry.ts). Replying and operating
 * are a person's acts, sent by the screen after the person confirms the card;
 * nothing here performs them (capabilities.decisions.test.ts).
 */
import { Elysia, t } from 'elysia';
import { recordAction, type RecordActionInput } from '../../services/assistant/action-log';
import {
  answerStatus,
  classifyByRule,
  createPrismaStatusSource,
  proposeOperation,
  proposeReply,
  type StatusSource,
} from '../../services/assistant/status';

/** Same ceiling as the other assistant routes (assistant-intake.routes.ts). */
const MAX_TEXT_LENGTH = 2000;

export interface AssistantStatusDeps {
  source: () => StatusSource;
  record: (input: RecordActionInput) => Promise<unknown>;
}

const textBody = t.Object({ text: t.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }) });

/**
 * Build the routes over a status source.
 *
 * @param deps - Where to read from and where the audit row goes / 読み取り元と監査記録
 * @returns The router / ルーター
 */
export function createAssistantStatusRoutes(deps: AssistantStatusDeps) {
  return new Elysia({ prefix: '/assistant' })
    .post(
      '/status',
      async ({ body }) => {
        const rule = classifyByRule(body.text);
        // A sentence that reached here without a status rule (a tab, a retry)
        // is answered as "what is running", the widest of the five.
        const route =
          rule?.intent === 'status'
            ? { focus: rule.focus, taskId: rule.taskId }
            : { focus: 'running' as const, taskId: null };
        const answer = await answerStatus(deps.source(), { ...route, question: body.text });
        await deps.record({
          capabilityId: 'task.status',
          status: 'executed',
          args: { text: body.text },
          result: {
            focus: answer.focus,
            taskId: answer.taskId,
            failed: answer.sections.filter((s) => s.failed).map((s) => s.key),
          },
        });
        return { success: true, ...answer };
      },
      { body: textBody },
    )

    .post(
      '/reply-draft',
      async ({ body }) => {
        const draft = await proposeReply(deps.source(), {
          text: body.text,
          recentTaskId: body.recentTaskId ?? null,
        });
        await deps.record({
          capabilityId: 'question.reply-draft',
          status: 'proposed',
          args: { text: body.text, recentTaskId: body.recentTaskId ?? null },
          result: { status: draft.status, ...('taskId' in draft ? { taskId: draft.taskId } : {}) },
        });
        return { success: true, draft };
      },
      {
        body: t.Object({
          text: t.String({ minLength: 1, maxLength: MAX_TEXT_LENGTH }),
          recentTaskId: t.Optional(t.Integer({ minimum: 1 })),
        }),
      },
    )

    .post(
      '/operate-draft',
      async ({ body }) => {
        const draft = await proposeOperation(deps.source(), { text: body.text });
        await deps.record({
          capabilityId: 'task.operate-draft',
          status: 'proposed',
          args: { text: body.text },
          result: { kind: draft.kind, ...('taskId' in draft ? { taskId: draft.taskId } : {}) },
        });
        return { success: true, draft };
      },
      { body: textBody },
    );
}

const assistantStatusRoutes = createAssistantStatusRoutes({
  source: createPrismaStatusSource,
  record: recordAction,
});

export default assistantStatusRoutes;
