/**
 * Supervision decisions routes
 *
 * `GET /supervision/decisions`: the human-decision inbox in one list. Reads
 * only; excluding tasks from auto-run is done by the inbox's own sync, never by
 * that request. `POST /supervision/decisions/protected-pr/approve`: a person's
 * in-app approval of a protected-path PR head (task 1742). Both collaborators
 * are injectable so the routes can be tested without a database.
 */
import { Elysia, t } from 'elysia';
import { createLogger } from '../../config/logger';
import type {
  ApproveFailure,
  ApproveInput,
  ApproveResult,
} from '../../services/supervision/decision-inbox-pr-approve';
import { getDecisionList } from '../../services/supervision/decision-inbox-service';
import type { DecisionList } from '../../services/supervision/decision-inbox-types';

const log = createLogger('routes:supervision-decisions');

const FAILURES: Record<ApproveFailure, { status: number; error: string }> = {
  not_candidate: { status: 404, error: 'このタスクの未マージ PR ではありません。' },
  lookup_failed: { status: 502, error: 'GitHub から PR を読み取れませんでした。' },
  not_open: { status: 409, error: 'PR は開いていません。' },
  no_protected_path: { status: 409, error: 'PR は保護パスを変更していません。' },
  head_changed: { status: 409, error: 'PR の先頭が変わりました。内容を確認し直してください。' },
  changes_requested: { status: 409, error: 'GitHub の差し戻しが解かれていません。' },
};

/** Loaded on demand, so reading the inbox does not pull in the write stack. */
const approveInApp = async (input: ApproveInput): Promise<ApproveResult> =>
  (await import('../../services/supervision/decision-inbox-pr-approve')).approveProtectedPr(input);

/**
 * Builds the routes around a list reader and an approver.
 *
 * @param read - Returns the current inbox / 現在の受付箱を返す関数
 * @param approve - Records a person's PR approval / 承認を記録する関数
 * @returns The Elysia plugin / ルート
 */
export function createSupervisionDecisionsRoutes(
  read: () => Promise<DecisionList>,
  approve: (input: ApproveInput) => Promise<ApproveResult> = approveInApp,
) {
  return new Elysia({ prefix: '/supervision' })
    .get('/decisions', async () => {
      const list = await read();
      return { success: true, ...list };
    })
    .post(
      '/decisions/protected-pr/approve',
      async ({ body, headers, set }) => {
        // Only the UI: an approval lets an irreversible merge through. The header is
        // a convention against agent shell-calls, not authentication.
        if (headers['x-rapitas-source'] !== 'ui') {
          log.warn(
            { taskId: body.taskId, source: headers['x-rapitas-source'] ?? null },
            'PR approval rejected: not a UI action',
          );
          set.status = 403;
          return {
            success: false,
            error: 'PR の承認は人の操作が必要です（X-Rapitas-Source: ui）。',
          };
        }
        const result = await approve(body);
        if (result.ok) return { success: true };
        set.status = FAILURES[result.reason].status;
        return { success: false, reason: result.reason, error: FAILURES[result.reason].error };
      },
      {
        // Every field declared: t.Object strips what it does not name.
        body: t.Object({
          taskId: t.Integer({ minimum: 1 }),
          prNumber: t.Integer({ minimum: 1 }),
          repository: t.String({ minLength: 1 }),
          headSha: t.String({ minLength: 1 }),
        }),
      },
    );
}

export const supervisionDecisionsRoutes = createSupervisionDecisionsRoutes(getDecisionList);

export default supervisionDecisionsRoutes;
