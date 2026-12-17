'use client';
/**
 * CiRepairRoundClose
 *
 * In the workflow card's header, offers to close an open CI-repair round with a
 * reason, which returns the task to waiting for merge. The round's details (failed
 * checks, what it waits for) are in the dialog and the button's tooltip: the header
 * pill is the only status shown under the card title (user request, 2026-12-17). Whether a round is open is derived from the
 * transition log (ci-repair-round-state.ts); the close route stays the final judge.
 * Not responsible for the PR's check status: the detail card on the same page shows it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, GitPullRequestClosed } from 'lucide-react';
import { Modal } from '@/components/ui/modal/Modal';
import type { CiRepairHold } from '@/types/task-auto-run.types';
import { API_BASE_URL } from '@/utils/api';
import {
  deriveOpenRound,
  closeErrorKey,
  isCloseAccepted,
  type RoundTransition,
  type RoundWait,
} from './ci-repair-round-state';

const MAX_REASON_CHARS = 500;
const STALE_KEYS: Record<string, string> = {
  ci_repair_stale_pr_merged: 'waitStalePrMerged',
  ci_repair_stale_head_changed: 'waitStaleHeadChanged',
  ci_repair_stale_unconfirmed: 'waitStaleUnconfirmed',
};
const FIELD_CLASS =
  'mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-800 focus:border-indigo-500 focus:outline-none dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100';

/**
 * @param props.taskId - Task shown on the page / 表示中のタスク
 * @param props.status - Task status, to mirror what the route accepts / タスクの状態
 * @param props.workflowStatus - Task workflow status / ワークフローの状態
 * @param props.updatedAt - Task `updatedAt`, a reload signal / 再取得の合図
 * @param props.hold - `task.autoRunCiRepairHold`, for the parked wait / 駐機の注釈
 * @param props.onClosed - Called after the route accepted the close / 受理後の通知
 */
export default function CiRepairRoundClose({
  taskId,
  status,
  workflowStatus,
  updatedAt,
  hold,
  onClosed,
}: {
  taskId: number;
  status: string | null | undefined;
  workflowStatus: string | null | undefined;
  /** Changes whenever the parent reloads the task; a new value re-reads the round. */
  updatedAt?: string | null;
  hold?: CiRepairHold | null;
  onClosed?: () => void;
}) {
  const t = useTranslations('ciRepairRound');
  const tc = useTranslations('common');
  const [rows, setRows] = useState<RoundTransition[] | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Key of the round the person closed; its notice shows until a different round opens.
  const [closedKey, setClosedKey] = useState<string | null>(null);
  const mounted = useRef(true);
  const loadSeq = useRef(0);
  const sending = useRef(false);
  const eligible = isCloseAccepted(status, workflowStatus);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/transitions`);
      if (!res.ok) return;
      const body = (await res.json()) as { success?: boolean; transitions?: RoundTransition[] };
      // A newer load started meanwhile; this answer is older than it.
      if (!mounted.current || seq !== loadSeq.current || !body.success) return;
      setRows(body.transitions ?? []);
    } catch {
      // Non-fatal: without the log there is no evidence of an open round, so nothing shows.
    }
  }, [taskId]);

  useEffect(() => {
    // status / workflowStatus / updatedAt only trigger the read: a round can open or
    // close under the same eligible status, and there is no polling (the parent's task reload is the signal).
    if (eligible) void load();
  }, [eligible, load, status, workflowStatus, updatedAt]);

  const round = eligible ? deriveOpenRound(rows) : null;

  const dismiss = () => {
    if (submitting) return;
    setIsOpen(false);
    setReason('');
    setError(null);
  };

  const submit = async () => {
    const trimmed = reason.trim();
    // The ref closes the gap before `submitting` re-renders, so a double click posts once.
    if (!trimmed || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/ci-repair-round/close`, {
        method: 'POST',
        // The route refuses callers that do not name a human source.
        headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
        body: JSON.stringify({ reason: trimmed }),
      });
      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        error?: unknown;
      } | null;
      if (!mounted.current) return;
      // Only `success: true` proves the round closed; an empty or unreadable 2xx does not.
      if (!res.ok || data?.success !== true) {
        setError(closeErrorKey(res.status, data?.error));
        return;
      }
      setClosedKey(round?.key ?? 'closed');
      setIsOpen(false);
      setReason('');
      void load();
      onClosed?.();
    } catch {
      if (mounted.current) setError('network');
    } finally {
      sending.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  if (closedKey !== null && (!round || round.key === closedKey)) {
    return (
      <span
        role="status"
        title={t('closedNotice')}
        className="inline-flex shrink-0 items-center rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700 dark:bg-green-900/30 dark:text-green-300"
      >
        <Check className="h-3 w-3" aria-hidden="true" />
        <span className="sr-only">{t('closedNotice')}</span>
      </span>
    );
  }
  if (!round) return null;

  const waits: RoundWait[] = hold
    ? [{ kind: 'parked', repairTaskId: hold.repairTaskId }, ...round.waits]
    : round.waits;
  const waitText = (w: RoundWait): string => {
    if (w.kind === 'parked') {
      return w.repairTaskId == null
        ? t('waitParkedUnknown')
        : t('waitParked', { taskId: w.repairTaskId });
    }
    if (w.kind === 'stale') return t(`${STALE_KEYS[w.cause]}`);
    return w.outcome ? t('waitPublishFailedWith', { outcome: w.outcome }) : t('waitPublishFailed');
  };

  const checks =
    round.failedChecks.length === 0 ? t('failedUnknown') : round.failedChecks.join(', ');
  const tooltip = [t('heading'), `${t('failedChecks')}: ${checks}`, ...waits.map(waitText)].join(
    '\n',
  );

  return (
    <>
      {/* NOTE: Zinc, not amber: the repair runs by itself and waits on nobody (amber is for a
          stop that waits on the person). */}
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        title={tooltip}
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-300 px-2 py-0.5 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
      >
        <GitPullRequestClosed className="h-3.5 w-3.5" aria-hidden="true" />
        {t('cta')}
      </button>

      <Modal
        open={isOpen}
        onClose={dismiss}
        icon={<GitPullRequestClosed className="h-4 w-4 text-amber-500" />}
        title={t('title')}
        footer={
          <>
            <button
              type="button"
              onClick={dismiss}
              disabled={submitting}
              className="px-3 py-1.5 text-xs text-zinc-500 hover:text-zinc-700 disabled:opacity-50 dark:hover:text-zinc-300"
            >
              {tc('cancel')}
            </button>
            <button
              type="button"
              onClick={submit}
              disabled={reason.trim() === '' || submitting}
              className="rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? t('submitting') : t('submit')}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs text-zinc-500 dark:text-zinc-400">
          <div>
            <p className="font-medium">{t('failedChecks')}</p>
            {round.failedChecks.length === 0 ? (
              <p>{t('failedUnknown')}</p>
            ) : (
              <ul className="list-disc pl-4">
                {round.failedChecks.map((name) => (
                  <li key={name}>{name}</li>
                ))}
              </ul>
            )}
          </div>
          {waits.length > 0 && (
            <div>
              <p className="font-medium">{t('waitHeading')}</p>
              <ul className="list-disc pl-4">
                {waits.map((w, i) => (
                  <li key={`${w.kind}-${i}`}>{waitText(w)}</li>
                ))}
              </ul>
            </div>
          )}
          <p>{t('intro')}</p>
          <label className="block">
            {t('reason')}
            <textarea
              aria-label={t('reason')}
              value={reason}
              onChange={(e) => setReason(e.target.value.slice(0, MAX_REASON_CHARS))}
              placeholder={t('reasonPlaceholder')}
              rows={3}
              maxLength={MAX_REASON_CHARS}
              required
              className={FIELD_CLASS}
            />
          </label>
          {error && (
            <p role="alert" className="text-rose-600 dark:text-rose-400">
              {t(`error.${error}`)}
            </p>
          )}
        </div>
      </Modal>
    </>
  );
}
