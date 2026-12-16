/**
 * blocked-task-escalation-copy
 *
 * Notification copy per exclusion reason: what the human/system must do next.
 * Split out of blocked-task-escalation (file-size limit, task 1797). Not responsible for sending.
 */
import type { BlockedExclusionReason } from './blocked-task-policy';

/** Per-reason copy: what the human/system must do next. */
export const REASON_COPY: Record<
  BlockedExclusionReason,
  { needs: string; notificationType: string }
> = {
  awaiting_question: {
    needs: '質問への回答が必要です。回答するまでこのタスクは再開されません。',
    notificationType: 'blocked_escalation_needs_answer',
  },
  verify_repair_exhausted: {
    needs: '検証修復の予算を使い切りました。タスクの分割が必要です。',
    notificationType: 'blocked_escalation',
  },
  verification_unverifiable: {
    needs:
      '検証環境の問題で正しさを確認できないため保留中です（自動再試行はしません）。検証環境（runtime ハーネス／base 同期）を復旧し、検証の再実行またはタスクの手動再試行で再開してください。',
    notificationType: 'blocked_escalation',
  },
  verify_no_convergence: {
    needs:
      '差し戻しが収束していません（同一の受入基準が繰り返し未対応）。タスク分割または仕様の見直しが必要です。' +
      '再計画はエージェントからは実行できません — タスク詳細ページの「計画の修正を依頼」（POST /workflow/tasks/:id/revise-plan）から人が依頼してください。',
    notificationType: 'blocked_escalation',
  },
  verify_many_rounds: {
    needs:
      '承認の後の検証の差し戻しが4回続き、人が止めると答えました。範囲を締める・直し方を決める・手で直す、のいずれかで進めてください。',
    notificationType: 'blocked_escalation',
  },
  retry_cap_exhausted: {
    needs: '自動再試行の上限に達しました。手動での調査が必要です。',
    notificationType: 'blocked_escalation',
  },
  pr_recovery_exhausted: {
    needs:
      'PR作成の自動復旧（軽量リトライ）を繰り返しても PR を作成できませんでした。GitHub 連携・権限・リポジトリ状態の手動確認が必要です。',
    notificationType: 'blocked_escalation',
  },
  abandoned_old: {
    needs: '長期間放置されています（自動再試行の対象期間外）。手動での調査が必要です。',
    notificationType: 'blocked_escalation',
  },
  manual_correction_pending: {
    needs:
      'PRが着地していないことが手動/システムにより判定済みです（自動再試行はしません）。' +
      '再実装タスクとの重複作業がないか確認した上で、再挑戦するか本タスクをクローズしてください。',
    notificationType: 'blocked_escalation',
  },
};
