'use client';
/**
 * DecisionInbox
 *
 * The decision inbox section of TaskWatch: what only a person can decide, with
 * the server's per-kind counts. The one write is approving a protected-path PR
 * (task 1742), behind a confirmation that shows what would merge. Reading the
 * inbox is TaskWatch's job.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('rapi-decision-inbox');

/** The four kinds of the decision inbox, in display order. */
const DECISION_KINDS = ['protectedPathPr', 'specDecision', 'securitySpec', 'budgetHalt'] as const;
type DecisionKind = (typeof DECISION_KINDS)[number];

/** Mirrors the backend `DecisionPrRef`. */
export interface DecisionPr {
  number: number;
  repository: string;
  headSha: string;
  protectedFiles: string[];
  changesRequested: boolean;
}

/** Mirrors the backend `DecisionItem`. */
export interface DecisionItem {
  taskId: number;
  kind: DecisionKind;
  summary: string;
  recommended: string;
  recommendedReason: string;
  pr?: DecisionPr;
}

/** Mirrors the backend `DecisionList` (`GET /supervision/decisions`). */
export interface DecisionList {
  items: DecisionItem[];
  counts: Record<DecisionKind, number>;
}

/** Refusal reasons the backend names; anything else is shown as `unknown`. */
const REASONS: ReadonlySet<string> = new Set([
  'not_candidate',
  'lookup_failed',
  'not_open',
  'no_protected_path',
  'head_changed',
  'changes_requested',
]);

/** Where a task opens from here. Headered, per the task-link rule. */
const taskHref = (id: number) => `/tasks/${id}?showHeader=true`;

const BUTTON =
  'rounded px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50 border border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800';

interface ApprovalProps {
  taskId: number;
  pr: DecisionPr;
  /** The inbox should be read again: approved, or the head moved. */
  onChanged: () => void;
  /** Show or clear the section's "head changed" warning. */
  onHeadChanged: (changed: boolean) => void;
}

/**
 * Approve one PR head: a button, then a confirmation naming what would merge.
 * Also used on the task page (ProtectedPrApprovalBanner).
 *
 * @param props - Task, PR head and refresh callbacks / 対象のタスク・PR と再取得
 */
export function ProtectedPrApproval({ taskId, pr, onChanged, onHeadChanged }: ApprovalProps) {
  const t = useTranslations('rapiDecisionApproval');
  const [confirming, setConfirming] = useState(false);
  const [state, setState] = useState<'idle' | 'sending' | 'approved'>('idle');
  const [error, setError] = useState<string | null>(null);

  const approve = async () => {
    setState('sending');
    setError(null);
    onHeadChanged(false);
    try {
      const res = await fetch(`${API_BASE_URL}/supervision/decisions/protected-pr/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
        body: JSON.stringify({
          taskId,
          prNumber: pr.number,
          repository: pr.repository,
          headSha: pr.headSha,
        }),
      });
      if (res.ok) {
        setState('approved');
        onChanged();
        return;
      }
      const body = (await res.json().catch(() => null)) as { reason?: string } | null;
      const reason = body?.reason && REASONS.has(body.reason) ? body.reason : 'unknown';
      logger.warn({ status: res.status, reason }, 'PR approval refused');
      if (reason === 'head_changed') {
        // This row is replaced by the new head, so the section carries the reason.
        onHeadChanged(true);
        onChanged();
      } else setError(reason);
      setState('idle');
    } catch (err) {
      logger.warn({ err }, 'could not send the PR approval');
      setError('unknown');
      setState('idle');
    }
  };

  if (pr.changesRequested)
    return (
      <p className="text-[10px] text-amber-700 dark:text-amber-400">{t('changesRequested')}</p>
    );
  if (state === 'approved')
    return <p className="text-[10px] text-zinc-500 dark:text-zinc-400">{t('approved')}</p>;
  if (!confirming)
    return (
      <button type="button" className={BUTTON} onClick={() => setConfirming(true)}>
        {t('approve')}
      </button>
    );
  return (
    <div className="space-y-1 rounded border border-amber-300 p-2 dark:border-amber-700">
      <p className="text-[11px] font-medium text-zinc-800 dark:text-zinc-100">
        {t('confirmTitle')}
      </p>
      <p className="text-[11px] text-zinc-700 dark:text-zinc-200">
        {t('pr', { repository: pr.repository, number: pr.number })}
      </p>
      <p className="break-all font-mono text-[10px] text-zinc-600 dark:text-zinc-300">
        {t('head', { sha: pr.headSha })}
      </p>
      <p className="text-[10px] text-zinc-500 dark:text-zinc-400">{t('files')}</p>
      <ul>
        {pr.protectedFiles.map((file) => (
          <li
            key={file}
            className="break-all font-mono text-[10px] text-zinc-600 dark:text-zinc-300"
          >
            {file}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="text-[10px] text-red-600 dark:text-red-400">
          {t(`error.${error}`)}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          className={BUTTON}
          disabled={state === 'sending'}
          onClick={() => void approve()}
        >
          {state === 'sending' ? t('sending') : t('confirm')}
        </button>
        <button
          type="button"
          className={BUTTON}
          disabled={state === 'sending'}
          onClick={() => {
            setConfirming(false);
            setError(null);
          }}
        >
          {t('cancel')}
        </button>
      </div>
    </div>
  );
}

/**
 * The decision inbox section. Counts come from the server, never from the rows held.
 *
 * @param props.decisions - The inbox, or null when it could not be read / 受付箱
 * @param props.onChanged - Read the inbox again / 再取得
 */
export function DecisionInbox({
  decisions,
  onChanged,
}: {
  decisions: DecisionList | null;
  onChanged: () => void;
}) {
  const t = useTranslations('rapiAvatar.watch.decisions');
  const ta = useTranslations('rapiDecisionApproval');
  const [headChanged, setHeadChanged] = useState(false);
  if (decisions === null)
    return <p className="text-[11px] text-red-600 dark:text-red-400">{t('failed')}</p>;
  const pending = DECISION_KINDS.filter((k) => (decisions.counts[k] ?? 0) > 0);
  return (
    <div className="space-y-1">
      <h4 className="text-[11px] font-semibold text-zinc-700 dark:text-zinc-200">{t('title')}</h4>
      {headChanged && (
        <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">
          {ta('error.head_changed')}
        </p>
      )}
      {pending.length === 0 && (
        <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('none')}</p>
      )}
      {pending.map((kind) => {
        const rows = decisions.items.filter((i) => i.kind === kind);
        return (
          <div
            key={kind}
            className="space-y-1 rounded-lg border border-amber-200 p-2 dark:border-amber-800"
          >
            <p className="flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-medium text-zinc-700 dark:text-zinc-200">
                {t(`kind.${kind}`)}
              </span>
              <span
                data-testid={`decision-count-${kind}`}
                className="shrink-0 text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400"
              >
                {decisions.counts[kind]}
              </span>
            </p>
            <ul className="space-y-1">
              {rows.map((item, i) => (
                <li
                  // The head is part of the key: a confirmation never survives a push.
                  key={
                    item.pr
                      ? `${item.taskId}-${item.pr.repository}#${item.pr.number}@${item.pr.headSha}`
                      : `${item.taskId}-${i}`
                  }
                  className="space-y-0.5"
                >
                  <p className="flex items-baseline gap-2">
                    <a
                      href={taskHref(item.taskId)}
                      className="shrink-0 text-[11px] tabular-nums text-zinc-700 hover:underline dark:text-zinc-200"
                    >
                      {t('task', { id: item.taskId })}
                    </a>
                    <span className="min-w-0 flex-1 break-words text-[11px] text-zinc-600 dark:text-zinc-300">
                      {item.summary}
                    </span>
                  </p>
                  {item.recommended !== '' && (
                    <p className="text-[10px] text-zinc-500 dark:text-zinc-400">
                      {t('recommended', { key: item.recommended })}
                    </p>
                  )}
                  {item.recommendedReason !== '' && (
                    <p className="text-[10px] text-zinc-400 dark:text-zinc-500">
                      {item.recommendedReason}
                    </p>
                  )}
                  {item.pr && (
                    <ProtectedPrApproval
                      taskId={item.taskId}
                      pr={item.pr}
                      onChanged={onChanged}
                      onHeadChanged={setHeadChanged}
                    />
                  )}
                </li>
              ))}
            </ul>
            {decisions.counts[kind] > rows.length && (
              <p className="text-[10px] text-zinc-400">{t('showing', { shown: rows.length })}</p>
            )}
          </div>
        );
      })}
    </div>
  );
}
