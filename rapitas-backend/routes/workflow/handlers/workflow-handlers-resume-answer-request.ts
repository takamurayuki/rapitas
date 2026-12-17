/**
 * Workflow Handlers / Resume Answer Request
 *
 * Validates an HTTP answer-question request: who is answering and what the body
 * carries. Applying the answer belongs to workflow-handlers-resume.ts.
 */
import { createLogger } from '../../../config';
import { ValidationError } from '../../../middleware/error-handler';
import { recordTransition } from '../../../services/workflow/transition-recorder';
import { humanSourceLabel } from '../../../utils/common/human-source';
import { isMalformedSelections, parseSelections, type AnswerSelection } from './answer-selections';

// NOTE: Logger name unchanged from before the split.
const log = createLogger('routes:workflow:resume');

/** Callers permitted to answer a spec question, and how each is labelled. */
const ANSWER_SOURCE_LABELS: Record<string, string> = {
  ui: 'ユーザー選択',
  operator: 'オペレーター代理回答',
};

/** A validated answer request. */
export interface AnswerRequest {
  answer: string;
  sourceLabel: string;
  selections: AnswerSelection[] | undefined;
  /** The `comments` item as sent (#1965); its shape is checked where it is used. */
  comments: unknown;
}

/**
 * Check the source header and the body.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param request - Body, headers and the response status holder. / リクエスト
 * @returns The validated answer. / 検証済みの回答
 * @throws {ValidationError} Missing source header, blank answer or unreadable selections. / 入力不正
 */
export async function readAnswerRequest(
  taskId: number,
  request: {
    body?: unknown;
    set: { status?: number };
    headers?: Record<string, string | undefined>;
  },
): Promise<AnswerRequest> {
  const { body, set, headers } = request;
  // A spec question is a decision the WORKFLOW is not entitled to make for
  // itself. Task 662 asked whether its 「視覚的に区別できる」 acceptance criterion
  // could be met with no UI, then answered itself 「UI追加なし」 through a shell
  // curl — and the archive recorded it as 「ユーザー選択」. The verifier then
  // correctly failed that criterion twice (it says 視覚的に; the diff had no UI)
  // and the task blocked on non-convergence. The escalation was right; the
  // scope waiver behind it was never granted by anyone.
  //
  // Mirrors the guard on PUT /tasks/:id/status (workflow-handlers-plan.ts):
  // server-internal callers never go through HTTP, so legitimate traffic here
  // always carries the header.
  const rawSource = headers?.['x-rapitas-source'];
  const sourceLabel = humanSourceLabel(rawSource, ANSWER_SOURCE_LABELS);
  if (!sourceLabel) {
    log.warn(
      { taskId, source: rawSource ?? null, ua: headers?.['user-agent'] ?? null },
      '[Workflow:Answer] Rejected spec answer: missing X-Rapitas-Source header (likely an agent shell-call)',
    );
    await recordTransition({
      taskId,
      fromStatus: null,
      // NOTE: Not 'awaiting_question'. The answer handlers take the latest row with that status
      // as the pending question, so this audit row replaced the real pause: the next answer lost
      // its cause and was applied as a plain resume (task 1938 left its mock question unanswered).
      toStatus: 'answer_blocked',
      actor: 'system',
      cause: 'spec_answer_blocked',
      metadata: { reason: 'missing X-Rapitas-Source header', source: rawSource ?? null },
      invariantViolation: true,
      invariantMessage: 'Agent attempted to answer its own spec question',
    }).catch(() => {});
    set.status = 400;
    throw new ValidationError(
      '仕様質問への回答には X-Rapitas-Source ヘッダ(ui|operator)が必要です。' +
        'エージェントが自身の仕様質問に回答することは許可されていません。',
    );
  }

  const answer =
    typeof (body as { answer?: string })?.answer === 'string'
      ? (body as { answer: string }).answer.trim()
      : '';
  if (!answer) {
    set.status = 400;
    throw new ValidationError('answer is required');
  }
  const rawSelections = (body as { selections?: unknown })?.selections;
  // NOTE: Refuse an unreadable shape instead of answering without the choice;
  // see isMalformedSelections for the 2026-11-26 criteria that never changed.
  if (isMalformedSelections(rawSelections)) {
    set.status = 400;
    throw new ValidationError(
      'selections must be an array of {"questionId": string, "selectedKey": string | null}',
    );
  }
  const selections = parseSelections(rawSelections);

  // NOTE: Comments are their own item; the answer text is never read for them (#1965).
  return { answer, sourceLabel, selections, comments: (body as { comments?: unknown })?.comments };
}
