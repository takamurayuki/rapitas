'use client';
/**
 * usePlanApprovalRequirements
 *
 * Reads which files of a plan need the human override, holds the reason the
 * user types, and decides whether an approval may be sent. Not responsible for
 * the approval request itself (useWorkflowApproval) or for rendering.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import type { WorkflowFile } from '@/types';
import type { useWorkflowApproval } from './useWorkflowApproval';

/** A hung request would otherwise keep approval disabled with no retry offered. */
const FETCH_TIMEOUT_MS = 15_000;

export type ApprovalRequirementsStatus = 'loading' | 'ready' | 'error';

interface FetchResult {
  key: string;
  status: 'ready' | 'error';
  schemaPaths: string[];
}

/** The parts of the plan file that tell one revision from another. */
export type ApprovalPlan = Partial<Pick<WorkflowFile, 'content' | 'lastModified'>>;

type ApprovePlan = ReturnType<typeof useWorkflowApproval>['approvePlan'];

/**
 * Override requirements of the plan currently waiting for approval.
 *
 * NOTE: A result counts only for the task, plan version and attempt it was
 * fetched for. Anything else reads as loading, so an approval can never be sent
 * on the strength of an older plan's answer.
 *
 * @param taskId - Task owning the plan / 計画を持つタスク
 * @param enabled - Whether the approval UI is on screen / 承認の画面が出ているか
 * @param plan - Plan shown to the user / 画面に出している計画
 * @returns Targets, typed reason and the guarded submit / 対象・理由・承認の送信
 */
export function usePlanApprovalRequirements(
  taskId: number,
  enabled: boolean,
  plan?: ApprovalPlan | null,
) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<FetchResult | null>(null);
  const [reason, setReason] = useState('');
  // The timestamp can be absent or unchanged across a revision, so the text is
  // part of the version too.
  const planVersion = JSON.stringify([plan?.lastModified ?? null, plan?.content ?? null]);
  const key = JSON.stringify([taskId, planVersion, attempt]);
  // Targets of the last successful read: the ones any typed reason was written for.
  const readTargets = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let settled = false;
    const settle = (status: FetchResult['status'], schemaPaths: string[] = []) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setResult({ key, status, schemaPaths });
    };
    const timer = setTimeout(() => {
      settle('error');
      controller.abort();
    }, FETCH_TIMEOUT_MS);

    const load = async () => {
      const res = await fetch(
        `${API_BASE_URL}/workflow/tasks/${taskId}/plan-approval-requirements`,
        { signal: controller.signal },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { success, schemaPaths } = (await res.json()) as {
        success?: unknown;
        schemaPaths?: unknown;
      };
      // Anything short of the full contract must not read as "nothing to override".
      if (
        success !== true ||
        !Array.isArray(schemaPaths) ||
        !schemaPaths.every((p) => typeof p === 'string')
      ) {
        throw new Error('invalid plan approval requirements');
      }
      // A response that arrives after cleanup must not touch the typed reason.
      if (settled) return;
      // A reason approves specific files. The server's plan can be ahead of the
      // one on screen, so the files themselves are compared too.
      const targets = JSON.stringify([...schemaPaths].sort());
      if (readTargets.current !== null && readTargets.current !== targets) setReason('');
      readTargets.current = targets;
      settle('ready', schemaPaths);
    };
    // The failure is shown as the error status with a retry button.
    load().catch(() => settle('error'));

    return () => {
      settled = true;
      clearTimeout(timer);
      controller.abort();
      setResult(null);
    };
  }, [enabled, taskId, key]);

  // A reason written for one plan must not carry over to another. Retrying the
  // fetch keeps it (unless the targets differ), so `attempt` is not a dependency.
  useEffect(() => () => setReason(''), [enabled, taskId, planVersion]);

  const current = enabled && result?.key === key ? result : null;
  const status: ApprovalRequirementsStatus = current?.status ?? 'loading';
  const schemaPaths = current?.schemaPaths ?? [];
  const needsOverride = schemaPaths.length > 0;
  const canApprove = status === 'ready' && (!needsOverride || reason.trim() !== '');

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const submitApproval = async (approvePlan: ApprovePlan) => {
    if (!canApprove) return;
    const outcome = needsOverride
      ? await approvePlan(true, undefined, true, reason)
      : await approvePlan(true);
    // A refusal can mean the plan changed under the screen; read the targets again.
    if (!outcome.success) reload();
  };

  return {
    status,
    schemaPaths,
    needsOverride,
    canApprove,
    reason,
    setReason,
    reload,
    submitApproval,
  };
}
