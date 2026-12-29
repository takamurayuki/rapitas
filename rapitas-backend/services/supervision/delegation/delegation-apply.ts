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
  type KindActivation,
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
  /** Always set: the confirmation re-reads the theme and refuses a paused one. */
  requireThemeRunning: true;
}

/** The answer entry; tests replace it. */
export type ApplyAnswer = (params: DelegatedAnswerParams) => Promise<unknown>;

let registered: ApplyAnswer | null = null;

/**
 * Register the production answer entry (`applyQuestionAnswerByKind`). Called by
 * the routes layer when it loads.
 *
 * NOTE: An injection instead of an import because services must not import
 * routes (import-graph rule services-must-not-import-routes), dynamic imports
 * included. Same shape as workflow/verify-save-port.ts.
 *
 * @param entry - The answer entry, or null to unregister / 適用口（null で解除）
 */
export function registerDelegatedAnswerEntry(entry: ApplyAnswer | null): void {
  registered = entry;
}

/**
 * The registered production answer entry.
 *
 * @param params - The delegated answer / 委任回答
 * @returns What the entry returns / 適用口の戻り値
 * @throws {Error} When the routes layer never registered one; nothing is answered then / 未登録の場合
 */
export const productionApplyAnswer: ApplyAnswer = (params) => {
  if (!registered) return Promise.reject(new Error('委任回答の適用口が登録されていません'));
  return registered(params);
};

/** One delegated answer to apply. */
export interface DelegatedAnswerInput {
  taskId: number;
  pauseTransitionId: number;
  file: QuestionFileSnapshot;
  taskUpdatedAt: Date;
  category: string;
  /** One entry per kind in the question; several only when `category` is `mixed`. */
  activations: KindActivation[];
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

/** What the mark and the audit record keep about the kinds. */
function kindFields({ category, activations }: DelegatedAnswerInput) {
  return {
    category,
    activationId: activations[0].activationId,
    ...(category === 'mixed' ? { kinds: activations } : {}),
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
  const kinds = input.activations.map((a) => a.category).join('、');
  const ids = input.activations.map((a) => a.activationId).join('、');
  return [
    '',
    '',
    `## ${DELEGATED_SOURCE_LABEL}`,
    `種類「${kinds}」の委任により、ラピが影の回答案をそのまま適用しました（起点 ${ids}）。`,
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
        ...kindFields(input),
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
    ...kindFields(input),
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
      requireThemeRunning: true,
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
