/**
 * useRapiLearned
 *
 * Loads what ラピ learned about the user and sends the user's confirm / correct /
 * remove. The list changes only after the server accepted the operation.
 * Not responsible for paging or for which row is being edited.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';

/** One learned preference as the list API returns it. */
export interface LearnedPreference {
  id: number;
  content: string;
  status: 'pending' | 'confirmed';
  sourceRefs: string[];
}

/** `changed`: the row on screen was out of date. `invalid`: the new text was refused. */
export type LearnedOutcome = 'ok' | 'changed' | 'invalid' | 'failed';

const BASE = () => `${API_BASE_URL}/assistant/preferences`;

/**
 * State and operations behind the learned-preference card.
 *
 * @returns items (null while loading or after a failed load), flags and operations / 一覧と状態と操作
 */
export function useRapiLearned() {
  const [items, setItems] = useState<LearnedPreference[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Exclude<LearnedOutcome, 'ok'> | null>(null);
  // A ref, not the state: a second click can arrive before the re-render.
  const inFlight = useRef(false);
  // Only the answer to the latest read is shown.
  const latestRead = useRef(0);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    let next: LearnedPreference[] | null = null;
    try {
      const res = await fetch(BASE());
      const body = (await res.json()) as { preferences?: unknown } | null;
      if (res.ok && Array.isArray(body?.preferences)) {
        next = body.preferences as LearnedPreference[];
      }
    } catch {
      // Reported through loadFailed: an unreadable list must not look empty.
    }
    if (read !== latestRead.current) return;
    setItems(next);
    setLoadFailed(next === null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const send = useCallback(
    async (
      path: string,
      init: { method: string; body?: Record<string, string> },
      apply: (list: LearnedPreference[]) => LearnedPreference[],
    ): Promise<LearnedOutcome | null> => {
      if (inFlight.current) return null;
      inFlight.current = true;
      setBusy(true);
      setNotice(null);
      let outcome: LearnedOutcome = 'failed';
      try {
        const res = await fetch(`${BASE()}/${path}`, {
          method: init.method,
          ...(init.body && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(init.body),
          }),
        });
        if (res.ok) outcome = 'ok';
        else if (res.status === 409 || res.status === 404) outcome = 'changed';
        else if (res.status === 400) outcome = 'invalid';
      } catch {
        // Stays 'failed'; the row is left as it was.
      }
      if (outcome === 'ok') setItems((list) => list && apply(list));
      else setNotice(outcome);
      // Buttons stay disabled until the stale list has been replaced.
      if (outcome === 'changed') await load();
      inFlight.current = false;
      setBusy(false);
      return outcome;
    },
    [load],
  );

  const replace = (id: number, content: string) => (list: LearnedPreference[]) =>
    list.map((p) => (p.id === id ? { ...p, content, status: 'confirmed' as const } : p));

  return {
    items,
    loadFailed,
    busy,
    notice,
    confirm: (id: number, expectedContent: string) =>
      send(
        `${id}/confirm`,
        { method: 'POST', body: { expectedContent } },
        replace(id, expectedContent),
      ),
    correct: (id: number, expectedContent: string, content: string) => {
      // The backend stores the trimmed text, so show the same one.
      const next = content.trim();
      return send(
        String(id),
        { method: 'PATCH', body: { expectedContent, content: next } },
        replace(id, next),
      );
    },
    remove: (id: number) =>
      send(String(id), { method: 'DELETE' }, (list) => list.filter((p) => p.id !== id)),
  };
}
