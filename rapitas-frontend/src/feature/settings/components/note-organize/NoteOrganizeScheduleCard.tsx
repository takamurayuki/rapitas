'use client';

/**
 * NoteOrganizeScheduleCard
 *
 * The on/off switch for the scheduled folder organize
 * (`UserSettings.noteOrganizeScheduledEnabled`, nav78 design §3.4, Q2 = (b)):
 * off by default; when on, notes not linked to a task are sorted into
 * folders at most once a day, and the result shows on the notes screen as
 * the last organize. Same shape as NoteMemoryCard.
 * Not responsible for the organize itself — that is the backend's.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import { Toggle } from '@/components/ui/Toggle';
import { createLogger } from '@/lib/logger';

const logger = createLogger('NoteOrganizeScheduleCard');

/**
 * The switch card. It stays disabled until the first read settles, so a
 * late read can never put back the value a save just replaced. The switch
 * moves only when the PATCH answer carries the requested value; anything
 * else is a failed save, which leaves the switch where it was and says so.
 */
export function NoteOrganizeScheduleCard() {
  const t = useTranslations('settings.noteOrganizeSchedule');
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // Read by the handler too: a disabled switch is not a guarantee every input path respects.
  const loadedRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'load' | 'save' | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/settings`);
        if (cancelled) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { noteOrganizeScheduledEnabled?: unknown };
        // NOTE: Only an explicit true is on — a server without the column omits it (default off).
        if (!cancelled) setEnabled(body.noteOrganizeScheduledEnabled === true);
      } catch (err) {
        logger.error('Failed to load settings', err);
        if (!cancelled) setError('load');
      } finally {
        if (!cancelled) {
          loadedRef.current = true;
          setLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const onToggle = useCallback(async (next: boolean) => {
    if (!loadedRef.current) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ noteOrganizeScheduledEnabled: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // NOTE: A 2xx alone is not proof of the stored value (a server without
      // the column answers 2xx and omits it), so the answer must carry it.
      const saved = ((await res.json()) as { noteOrganizeScheduledEnabled?: unknown } | null)
        ?.noteOrganizeScheduledEnabled;
      if (saved !== next) throw new Error(`saved value ${String(saved)} is not ${next}`);
      setEnabled(next);
    } catch (err) {
      // NOTE: The switch only moves once the server has stored the value.
      logger.error('Failed to save', err);
      setError('save');
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <div className="rounded-xl border border-zinc-200 bg-white px-6 py-4 dark:border-zinc-700 dark:bg-zinc-900">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{t('title')}</div>
          <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">{t('description')}</p>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{t('resultNote')}</p>
          {error && (
            <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
              {t(error === 'load' ? 'loadError' : 'saveError')}
            </p>
          )}
        </div>
        <Toggle
          checked={enabled}
          onChange={onToggle}
          disabled={busy || !loaded}
          color="indigo"
          srLabel={t('srLabel')}
        />
      </div>
    </div>
  );
}
