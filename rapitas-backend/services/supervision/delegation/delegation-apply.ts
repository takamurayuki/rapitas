/**
 * delegation-apply
 *
 * Applies ラピ's shadow draft to one waiting question as the real answer
 * (task 1746), through the same answer entry the no-reply auto-answer uses:
 * the lock, the version re-check against the snapshot and the answer-slot CAS
 * all apply, so a person who answers first always wins. Then writes one audit
 * record. NOT responsible for deciding whether the question may be answered
 * (delegation-exclusion.ts).
 */
import { createLogger } from '../../../config/logger';
import { ConflictError } from '../../../middleware/error-handler';
import {
  buildDelegationMarker,
  DELEGATED_SOURCE_LABEL,
  DELEGATION_MARKER_KEY,
} from '../../workflow/delegated-answer-marker';
import type { DelegatedSelection } from './delegation-exclusion';
import { DELEGATED_ANSWER_CAPABILITY } from './delegation-policy';

const log = createLogger('supervision:delegation');

/** The question.md version the answer is decided from. */
export interface QuestionFileSnapshot {
  id: number;
  sha256: string;
  updatedAt: Date;
  content: string;
}

/** What the answer entry receives; a subset of `ApplyQuestionAnswerByKindParams`. */
export interface DelegatedAnswerParams {
  taskId: number;
  answer: string;
  actor: 'system';
  sourceLabel: string;
  selections: { questionId: string; selectedKey: string }[];
  extraMetadata: Record<string, unknown>;
  autoAnswer: {
    pauseTransitionId: number;
    file: QuestionFileSnapshot;
    taskUpdatedAt: Date;
    noteBlock: string;
  };
}

/** The answer entry; tests replace it. */
export type ApplyAnswer = (params: DelegatedAnswerParams) => Promise<unknown>;

/** The production answer entry, loaded lazily so this module does not pull in the routes layer. */
export const productionApplyAnswer: ApplyAnswer = async (params) =>
  (
    await import('../../../routes/workflow/handlers/workflow-handlers-resume-dispatch')
  ).applyQuestionAnswerByKind(params);

/** One delegated answer to apply. */
export interface DelegatedAnswerInput {
  taskId: number;
  pauseTransitionId: number;
  file: QuestionFileSnapshot;
  taskUpdatedAt: Date;
  category: string;
  activationId: string;
  shadowActionId: number;
  selections: DelegatedSelection[];
}

/** The slice of the Prisma client the audit record uses. */
export interface DelegationAuditDb {
  assistantAction: {
    findMany(args: unknown): Promise<{ id: number; argumentsJson: string | null }[]>;
    create(args: unknown): Promise<{ id: number }>;
  };
}

function answerText(input: DelegatedAnswerInput): string {
  return [
    DELEGATED_SOURCE_LABEL,
    '',
    ...input.selections.map((s) => `${s.questionId}: ${s.selectedKey}。理由: ${s.reason}`),
  ].join('\n');
}

function noteBlock(input: DelegatedAnswerInput): string {
  return [
    '',
    '',
    `## ${DELEGATED_SOURCE_LABEL}`,
    `種類「${input.category}」の委任により、ラピが影の回答案をそのまま適用しました（起点 ${input.activationId}）。`,
    ...input.selections.map((s) => `- ${s.questionId}: ${s.selectedKey}`),
  ].join('\n');
}

async function recordAudit(db: DelegationAuditDb, input: DelegatedAnswerInput, now: Date) {
  const key = `delegated:pause:${input.pauseTransitionId}`;
  const existing = await db.assistantAction.findMany({
    where: { capabilityId: DELEGATED_ANSWER_CAPABILITY, argumentsJson: key },
    select: { id: true, argumentsJson: true },
  });
  if (existing.length > 0) return;
  await db.assistantAction.create({
    data: {
      capabilityId: DELEGATED_ANSWER_CAPABILITY,
      status: 'executed',
      taskId: input.taskId,
      argumentsJson: key,
      resultJson: JSON.stringify({
        category: input.category,
        activationId: input.activationId,
        pauseTransitionId: input.pauseTransitionId,
        taskId: input.taskId,
        selections: input.selections,
        appliedAt: now.toISOString(),
      }),
    },
  });
}

/**
 * Apply one delegated answer.
 *
 * @param db - Prisma client slice for the audit record. / クライアント
 * @param input - The pause, its question version and the choices. / 停止・質問の版・選択
 * @param deps - Answer entry and clock. / 適用口と現在時刻
 * @returns `applied`, or `conflict` when someone else answered first or the question changed. / 結果
 * @throws When the answer entry fails for another reason. / それ以外の失敗
 */
export async function applyDelegatedAnswer(
  db: DelegationAuditDb,
  input: DelegatedAnswerInput,
  deps: { applyAnswer: ApplyAnswer; now?: Date },
): Promise<'applied' | 'conflict'> {
  const marker = buildDelegationMarker({
    category: input.category,
    activationId: input.activationId,
    pauseTransitionId: input.pauseTransitionId,
    shadowActionId: input.shadowActionId,
  });
  try {
    await deps.applyAnswer({
      taskId: input.taskId,
      answer: answerText(input),
      actor: 'system',
      sourceLabel: DELEGATED_SOURCE_LABEL,
      selections: input.selections.map(({ questionId, selectedKey }) => ({
        questionId,
        selectedKey,
      })),
      extraMetadata: { [DELEGATION_MARKER_KEY]: marker },
      autoAnswer: {
        pauseTransitionId: input.pauseTransitionId,
        file: input.file,
        taskUpdatedAt: input.taskUpdatedAt,
        noteBlock: noteBlock(input),
      },
    });
  } catch (err) {
    if (err instanceof ConflictError) {
      log.info({ taskId: input.taskId, err: err.message }, '[delegation] lost to another answer');
      return 'conflict';
    }
    throw err;
  }
  // NOTE: The marked transition is the record of truth; a lost audit row only
  // makes the next pass read the answer from that transition.
  await recordAudit(db, input, deps.now ?? new Date()).catch((err) =>
    log.warn({ err, taskId: input.taskId }, '[delegation] audit record not written'),
  );
  log.info(
    { taskId: input.taskId, category: input.category, pauseTransitionId: input.pauseTransitionId },
    '[delegation] answered under delegation',
  );
  return 'applied';
}
