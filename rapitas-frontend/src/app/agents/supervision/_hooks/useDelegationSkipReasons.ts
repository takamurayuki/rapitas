'use client';
/**
 * useDelegationSkipReasons
 *
 * Fetches the per-reason counts of questions ラピ left unanswered from
 * /supervision/delegation. An unreadable value is surfaced as an error, never
 * as "no skips".
 */

import { useEffect, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';

const logger = createLogger('useDelegationSkipReasons');

/** Same cadence as the acceptance status on this page. */
const POLL_INTERVAL_MS = 60_000;

export interface UseDelegationSkipReasonsReturn {
  skippedByReason: Record<string, number> | null;
  loading: boolean;
  error: boolean;
}

/** True only for a plain object whose values are all numbers. */
function isCounts(value: unknown): value is Record<string, number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((count) => typeof count === 'number')
  );
}

/**
 * Loads and periodically refreshes the skip-reason counts.
 *
 * @returns Counts plus loading/error flags / 理由別件数と読み込み・エラー状態
 */
export function useDelegationSkipReasons(): UseDelegationSkipReasonsReturn {
  const [state, setState] = useState<UseDelegationSkipReasonsReturn>({
    skippedByReason: null,
    loading: true,
    error: false,
  });

  useEffect(() => {
    let issued = 0;
    let applied = 0;
    let disposed = false;

    const load = async () => {
      const id = ++issued;
      let counts: Record<string, number> | null = null;
      try {
        const res = await fetch(`${API_BASE_URL}/supervision/delegation`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { success?: boolean; skippedByReason?: unknown };
        // NOTE: the backend answers 200 with null when it cannot read the records.
        if (!body.success || !isCounts(body.skippedByReason)) {
          throw new Error('unreadable skip reasons');
        }
        counts = body.skippedByReason;
      } catch (err) {
        logger.error('Failed to fetch delegation skip reasons:', err);
      }
      // Polls can overlap; a slow earlier response must not replace a newer one.
      if (disposed || id < applied) return;
      applied = id;
      // A failed refresh drops the old counts so they are not read as current.
      setState({ skippedByReason: counts, loading: false, error: counts === null });
    };

    void load();
    const timer = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, []);

  return state;
}
