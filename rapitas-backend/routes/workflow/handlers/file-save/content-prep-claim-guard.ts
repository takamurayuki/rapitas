/**
 * FileSave claim guard
 *
 * Refuses a verify.md whose json:verify-claim block is closed but not valid JSON, before
 * anything is written. Not responsible for the other malformed kinds (they are saved and
 * sent back by the verify gate) or for persistence.
 */

import { createLogger } from '../../../../config/logger';
import { HTTP_STATUS } from '../../../../utils/common/http-status';
import { CLAIM_WRITING_GUIDE } from '../../../../services/workflow/verify-claim-unreadable';
import {
  describeUnreadableClaim,
  type UnreadableClaimDetail,
} from '../../../../services/workflow/verify-claim.unreadable-detail';
import type { ContentPrepOutcome } from './content-prep';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Build the refusal for an unreadable claim.
 *
 * @param taskId - Task being saved. / 対象タスク
 * @param content - verify.md body. / verify.md 本文
 * @returns A 422 (unreadable) or 503 (check failed) outcome, or null when readable or absent. / 拒否結果（読める・無しなら null）
 */
export async function refuseUnreadableClaim(
  taskId: number,
  content: string,
): Promise<ContentPrepOutcome | null> {
  // NOTE: fail-closed. A check that throws cannot tell a broken claim from a good one, so
  // the save is refused (503, retryable) rather than persisting a body it could not read.
  // The detector is imported statically so a load failure cannot reach this point at runtime.
  let claim: UnreadableClaimDetail | null;
  try {
    claim = describeUnreadableClaim(content);
  } catch (err) {
    try {
      log.warn({ err, taskId }, '[Workflow] verify-claim readability check failed; save refused');
    } catch {
      // A failing logger must not cancel the refusal.
    }
    return {
      ok: false,
      status: HTTP_STATUS.SERVICE_UNAVAILABLE,
      body: {
        error:
          'verify.md の json:verify-claim の読み取り検査に失敗したため保存しませんでした。内容を変えずに再送してください。',
      },
    };
  }
  if (!claim) return null;
  try {
    log.warn(
      { taskId, startLine: claim.startLine, endLine: claim.endLine },
      '[Workflow] Rejected verify.md save: json:verify-claim block is not valid JSON',
    );
  } catch {
    // A failing logger must not cancel the refusal.
  }
  return {
    ok: false,
    status: HTTP_STATUS.UNPROCESSABLE_ENTITY,
    body: {
      error:
        `verify.md の json:verify-claim の囲み（${claim.startLine}〜${claim.endLine} 行目）が JSON として読めないため保存しませんでした。` +
        `ひな形は文字列の置換で埋めず、JSON として組み立てて書き出してください（置換の特殊記号 $' $\` $& が evidence に入ると壊れます）。` +
        `囲みを閉じた直後に残りが続いていないか確認し、直して再送してください。${CLAIM_WRITING_GUIDE}`,
      claim,
    },
  };
}
