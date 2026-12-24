/**
 * useScreenUsage
 *
 * Reads the 14-day screen usage follow-up of one task and sends the person's answer,
 * approval or dismissal. Not responsible for what is drawn (ScreenUsageCheck).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';

export type ScreenUsageChoice = 'useful' | 'inconvenient' | 'unused';

/** What the backend says about the follow-up of a task. */
export interface ScreenUsageView {
  state: 'none' | 'asked' | 'proposal' | 'closed';
  title: string;
  answer: { choice: ScreenUsageChoice; reason: string } | null;
}

/**
 * The follow-up of a task and the three writes on it.
 *
 * @param taskId - Task on screen / 表示中のタスク
 * @returns The view (null until read, or when the read failed), busy and failed flags, and send / 状態と送信
 */
export function useScreenUsage(taskId: number) {
  // NOTE: Kept with the task it belongs to, so a late response of the task shown before
  // is never drawn under another one.
  const [loaded, setLoaded] = useState<{ taskId: number; view: ScreenUsageView } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const sending = useRef(false);
  const shown = useRef(taskId);
  shown.current = taskId;
  const url = `${API_BASE_URL}/workflow/tasks/${taskId}/screen-usage`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(url);
      if (!res.ok) return;
      const view = (await res.json()) as ScreenUsageView;
      if (shown.current === taskId) setLoaded({ taskId, view });
    } catch {
      // Auxiliary display — a failed read just leaves the panel out.
    }
  }, [url, taskId]);

  useEffect(() => {
    setFailed(false);
    void load();
  }, [load]);

  const send = async (path: 'answer' | 'approve' | 'dismiss', body?: object) => {
    // A ref, not the state: two presses before the next render must send once.
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    // A refusal of the task shown before must not be reported under another one.
    const refused = () => {
      if (shown.current === taskId) setFailed(true);
    };
    try {
      const res = await fetch(`${url}/${path}`, {
        method: 'POST',
        // The backend refuses a write without this header: only the person may answer or approve.
        headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) refused();
      // Also after a refusal: an answer given elsewhere must show up here.
      await load();
    } catch {
      refused();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  return { view: loaded?.taskId === taskId ? loaded.view : null, busy, failed, send };
}
