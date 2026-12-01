'use client';
/**
 * useOperationConfirm
 *
 * The supervisor's common operations from ラピ's chat — add a dependency,
 * free a slot, stop a task. ラピ proposes (`POST /assistant/operate-draft`,
 * which changes nothing); the person's press runs the act through the route
 * the task screen already uses, with the human header.
 *
 * Not responsible for drawing.
 */
import { useCallback, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('rapi-operate');

/** A prerequisite as the draft lists it. */
export interface DraftPrerequisite {
  id: number;
  title: string;
  status: string;
}

export type StopLoss =
  | 'uncommittedChanges'
  | 'worktree'
  | 'statusToTodo'
  | 'queueItems'
  | 'themeAutoRun';

/** What `POST /assistant/operate-draft` proposes. Mirrors the backend's `OperateDraft`. */
export type OperateDraft =
  | {
      kind: 'dependency';
      taskId: number;
      title: string;
      current: DraftPrerequisite[];
      adding: DraftPrerequisite[];
      missing: number[];
    }
  | {
      kind: 'free-slot';
      taskId: number;
      title: string;
      holds: string[];
      queued: boolean;
      warning?: 'notHeld';
    }
  | { kind: 'stop'; taskId: number; title: string; status: string; losses: StopLoss[] }
  | { kind: 'needsTask'; operation: string | null }
  | { kind: 'notFound'; taskId: number };

/** The outcome of pressing the button. */
export type OperationResult = { ok: true } | { ok: false; status: number; inFlight?: boolean };

const HUMAN = { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' } as const;

/**
 * Merge the prerequisites read just now with the ones being added.
 *
 * The PUT replaces the whole set, so what is there must be read again right
 * before it, not taken from when the card was drawn.
 *
 * @param current - Ids stored now / 現在の依存ID
 * @param adding - Ids to add / 追加するID
 * @returns The full set to store, current first / 保存する依存ID
 */
export function mergeDependencies(current: number[], adding: number[]): number[] {
  return [...new Set([...current, ...adding])];
}

async function runDependency(taskId: number, adding: number[]): Promise<Response> {
  const res = await fetch(`${API_BASE_URL}/tasks/${taskId}/dependencies`);
  if (!res.ok) return res;
  const data = (await res.json()) as { prerequisites?: Array<{ id: number }> };
  const current = (data.prerequisites ?? []).map((p) => p.id);
  return fetch(`${API_BASE_URL}/tasks/${taskId}/dependencies`, {
    method: 'PUT',
    headers: HUMAN,
    body: JSON.stringify({ dependsOn: mergeDependencies(current, adding) }),
  });
}

/**
 * Hold the operation draft and the act.
 *
 * @returns The draft, the acknowledgement, and the actions / 下書き・確認・操作
 */
export function useOperationConfirm() {
  const [draft, setDraft] = useState<OperateDraft | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<OperationResult | null>(null);
  /** For a stop: the person ticked "I understand what is lost". */
  const [acknowledged, setAcknowledged] = useState(false);
  const inFlight = useRef(false);

  const propose = useCallback(async (text: string) => {
    setLoading(true);
    setError(false);
    setResult(null);
    setAcknowledged(false);
    try {
      const res = await fetch(`${API_BASE_URL}/assistant/operate-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setDraft(((await res.json()) as { draft: OperateDraft }).draft);
    } catch (err) {
      logger.warn({ err }, 'operation draft failed');
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  const runnable =
    !!draft &&
    (draft.kind === 'free-slot' ||
      (draft.kind === 'dependency' && draft.adding.length > 0) ||
      (draft.kind === 'stop' && acknowledged));

  const run = useCallback(async () => {
    if (!draft || !runnable || inFlight.current) return;
    inFlight.current = true;
    setRunning(true);
    try {
      let res: Response;
      if (draft.kind === 'dependency') {
        res = await runDependency(
          draft.taskId,
          draft.adding.map((a) => a.id),
        );
      } else if (draft.kind === 'free-slot') {
        res = await fetch(`${API_BASE_URL}/workflow/tasks/${draft.taskId}/release-queue-slot`, {
          method: 'POST',
          headers: HUMAN,
          body: JSON.stringify({}),
        });
      } else if (draft.kind === 'stop') {
        res = await fetch(`${API_BASE_URL}/tasks/${draft.taskId}/stop-execution`, {
          method: 'POST',
          headers: HUMAN,
          body: JSON.stringify({}),
        });
      } else {
        return;
      }
      if (res.ok) setResult({ ok: true });
      else {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setResult({
          ok: false,
          status: res.status,
          inFlight: body?.error === 'execution_in_flight',
        });
      }
    } catch (err) {
      logger.warn({ err }, 'operation failed');
      setResult({ ok: false, status: 0 });
    } finally {
      inFlight.current = false;
      setRunning(false);
    }
  }, [draft, runnable]);

  return {
    draft,
    loading,
    error,
    running,
    result,
    acknowledged,
    setAcknowledged,
    runnable,
    propose,
    run,
  };
}
