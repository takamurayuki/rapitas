/**
 * Question Timeout Notifications
 *
 * The two notices of the question-timeout pass (task 1654): a task was held
 * because its question had no choosable recommendation, and a question is
 * left waiting for a human. Kept out of notification-service.ts (over 300
 * lines, and mocked whole by many tests). Not responsible for deciding when
 * to send them or for the once-per-question guard.
 */
import { createNotification } from './notification-service';
import { buildNotificationI18n } from './notification-i18n';

/** Japanese and English labels; the i18n templates pick reasonLabel / reasonLabelEn. */
const HOLD_REASON_LABELS: Record<string, string> = {
  no_recommendation: '推奨案が無い問いがある',
  free_text: '自由に書く答えが要る問いがある',
  unparsable: '選択肢を読み取れない',
  auto_adopt_cap: '自動採用の上限に達した',
  criteria_changed: '質問の後に完了条件が変わった',
};

const HOLD_REASON_LABELS_EN: Record<string, string> = {
  no_recommendation: 'a question has no recommendation',
  free_text: 'a question needs a free-text answer',
  unparsable: 'the options could not be read',
  auto_adopt_cap: 'the auto-adoption limit was reached',
  criteria_changed: 'the completion criteria changed after the question',
};

const WAIT_REASON_LABELS: Record<string, string> = {
  theme_stopped: 'テーマの自動実行が停止中',
  protected_path: '保護パスかスキーマに触れる',
  marked: '推奨が運用者の作業・検査の変更・計画の作り直しを求める',
  no_reason: '推奨の理由が無い',
  override_hold: '人の上書きでしか解けない検査が落ちている',
  already_excluded: '自動実行の対象外にされている',
  file_split_human_required: 'ファイル件数による分割には人の判断が必要',
  file_split_apply_failed: '大きさの確認への回答を適用できなかった',
  plan_decision_human_required: '計画と決定事項の質問には人の判断が必要',
  plan_decision_apply_failed: '計画と決定事項の質問への回答を適用できなかった',
};

const WAIT_REASON_LABELS_EN: Record<string, string> = {
  theme_stopped: "the theme's auto-run is stopped",
  protected_path: 'it touches a protected path or the schema',
  marked: 'the recommendation needs operator work, a gate change or a new plan',
  no_reason: 'the recommendation has no reason',
  override_hold: 'a check only a human override can clear is failing',
  already_excluded: 'the task is excluded from auto-run',
  file_split_human_required: 'the file-count split question needs a human decision',
  file_split_apply_failed: 'the answer to the file-count question could not be applied',
  plan_decision_human_required: 'the plan decision question needs a human decision',
  plan_decision_apply_failed: 'the answer to the plan decision question could not be applied',
};

/**
 * Notify that a task was held (taken out of auto-run) by a question timeout.
 *
 * @param taskId - Task / タスクID
 * @param taskTitle - Task title / タスク名
 * @param reason - Hold reason code / 保留の理由
 * @param minutes - Configured wait / 待った時間（分）
 * @returns The created notification / 作成した通知
 */
export async function notifyQuestionHeld(
  taskId: number,
  taskTitle: string,
  reason: string,
  minutes: number,
) {
  const reasonLabel = HOLD_REASON_LABELS[reason] ?? reason;
  return createNotification({
    type: 'system',
    title: '回答の無い質問のタスクを保留にしました',
    message: `タスク「${taskTitle}」の質問に${minutes}分回答が無く、選べる推奨案が無いため保留にしました（${reasonLabel}）。回答すると自動実行に戻ります。`,
    link: `/?panel=${taskId}`,
    metadata: { taskId, reason: 'question_held', holdReason: reason, minutes },
    i18n: buildNotificationI18n('question_held', {
      taskTitle,
      minutes,
      reasonLabel,
      reasonLabelEn: HOLD_REASON_LABELS_EN[reason] ?? reason,
    }),
  });
}

/**
 * Notify that a question past the configured wait is left for a human.
 *
 * @param taskId - Task / タスクID
 * @param taskTitle - Task title / タスク名
 * @param reason - Why it is not adopted / 自動採用しない理由
 * @param minutes - Configured wait / 待った時間（分）
 * @returns The created notification / 作成した通知
 */
export async function notifyQuestionWaitingHuman(
  taskId: number,
  taskTitle: string,
  reason: string,
  minutes: number,
) {
  const reasonLabel = WAIT_REASON_LABELS[reason] ?? reason;
  return createNotification({
    type: 'system',
    title: '人の回答が要る質問が待っています',
    message: `タスク「${taskTitle}」の質問に${minutes}分回答がありません。自動では採用しません（${reasonLabel}）。`,
    link: `/?panel=${taskId}`,
    metadata: { taskId, reason: 'question_timeout_waiting', waitReason: reason, minutes },
    i18n: buildNotificationI18n('question_timeout_waiting', {
      taskTitle,
      minutes,
      reasonLabel,
      reasonLabelEn: WAIT_REASON_LABELS_EN[reason] ?? reason,
    }),
  });
}
