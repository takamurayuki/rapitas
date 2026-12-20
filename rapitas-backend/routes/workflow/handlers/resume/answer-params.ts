/**
 * Resume / Answer Params
 *
 * Input and outcome types of the question-answer dispatcher. Types only; the routing lives in
 * ../workflow-handlers-resume-dispatch.ts, which re-exports them.
 */
import type { TransitionActor } from '../../../../services/workflow/transition-recorder';
import type { QuestionKind } from '../../../../services/workflow/question-kind-resolver';
import type { TimeoutDedicatedAnswer } from '../../../../services/workflow/task-fit/file-split/file-split-timeout-keep';
import type { AnswerSelection } from '../workflow-handlers-resume';
import type { ExpectedQuestionVersion } from '../workflow-handlers-resume-guards';
import type { AutoAnswerSnapshot } from '../workflow-handlers-resume-auto-answer-guard';

/**
 * The `kind` a routed answer resolves to. Extends {@link QuestionKind} (why
 * the question was raised) with `plan_revision` — an OUTCOME of routing, not
 * a raise-time reason, so it deliberately does not join `QuestionKind` itself
 * (task 933).
 */
export type QuestionAnswerKind = QuestionKind | 'plan_revision';

/** Input to {@link applyQuestionAnswerByKind}. */
export interface ApplyQuestionAnswerByKindParams {
  taskId: number;
  /**
   * Answer text. Required for `spec_change` (rejected with a
   * `ValidationError` when absent — a resume-from-question caller with no
   * answer body must never silently treat an unconfirmed spec change as
   * answered). Optional for `execution_continuation`/`completion_confirmation`,
   * matching `resume-from-question`'s historical no-body shape. / 回答本文
   */
  answer?: string;
  /** Who is recorded as having answered. / 記録するactor */
  actor: TransitionActor;
  /** Label folded into question.md's answer heading (intake path only). / 回答元ラベル */
  sourceLabel?: string;
  selections?: AnswerSelection[];
  /** Comments left on a mock (#1965), checked by the screen-mock answer, not here. / モックへのコメント（未検査） */
  comments?: unknown;
  /** Extra fields merged into the recorded transition's metadata. / 追加メタデータ */
  extraMetadata?: Record<string, unknown>;
  /**
   * Let this answer supersede a stop that sealed the pause (task 944). Set
   * ONLY by a caller that has proven the answer is human — `answer-question`
   * verifies `X-Rapitas-Source` before passing it. Honoured only together
   * with `actor:'user'` on a task still in `awaiting_question`. / 停止の上書きを要求
   */
  stopOverride?: boolean;
  /** 人の回答で旧改訂フラグの上書きを指定する。 */
  resumeImplementer?: boolean;
  /** Unattended answers only: refuse when the question changed since read (task 1654). / 読んだ質問の版 */
  expectedQuestion?: ExpectedQuestionVersion;
  /** 専用質問に時間切れで回答する見回り専用。 */
  timeoutDedicatedAnswer?: TimeoutDedicatedAnswer;
  /**
   * Set only by the no-reply auto-answer (task 1537): what it decided from.
   * Re-checked inside the lock; the slot is claimed on the snapshot's
   * `Task.updatedAt`, and the 自動採用 note is appended only after that.
   */
  autoAnswer?: AutoAnswerSnapshot;
  /** ラピの委任回答だけが指定する。確定と同じトランザクションでテーマの停止を確かめる（task 1746）。 */
  requireThemeRunning?: true;
}
