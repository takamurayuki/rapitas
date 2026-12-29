'use client';
/**
 * useGoalReschedule
 *
 * This week's reschedule draft of one goal and the person's confirmation of it.
 * Not responsible for how the draft is calculated (backend).
 */
import { useEffect, useRef, useState } from 'react';
import { apiErrorMessage, goalsApi } from './goals-api';
import type { RescheduleDraft } from './goals.types';

/** Why the panel shows an error line; `message` is the backend's sentence, if any. */
export interface RescheduleError {
  kind: 'load' | 'confirm';
  message: string | null;
}

/**
 * Load the draft and expose its confirmation.
 *
 * @param goalId - The goal (project) id / ゴールのID
 * @returns Draft, error, sending state and confirm / 案と状態と確定操作
 */
export function useGoalReschedule(goalId: number) {
  const [draft, setDraft] = useState<RescheduleDraft | null>(null);
  const [error, setError] = useState<RescheduleError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Synchronous guard: state updates after a click, so a fast second click would still get through.
  const inFlight = useRef(false);

  useEffect(() => {
    let stale = false;
    goalsApi
      .reschedule(goalId)
      .then((res) => {
        if (!stale) setDraft(res.draft);
      })
      .catch((err: unknown) => {
        if (!stale) setError({ kind: 'load', message: apiErrorMessage(err) });
      });
    return () => {
      stale = true;
    };
  }, [goalId]);

  const confirm = async () => {
    if (!draft || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      await goalsApi.confirmReschedule(goalId, draft.id);
      setDraft(null);
    } catch (err) {
      setError({ kind: 'confirm', message: apiErrorMessage(err) });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return { draft, error, submitting, confirm };
}
