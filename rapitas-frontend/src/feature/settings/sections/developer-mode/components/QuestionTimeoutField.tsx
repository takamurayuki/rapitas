'use client';
/**
 * QuestionTimeoutField
 *
 * The auto-run settings rows for unanswered questions (task 1654): a switch
 * that stops the automatic adoption / hold / notice, and the minutes a
 * question waits (5..240, saved on blur). The minutes input is disabled with
 * a note while RAPITAS_QUESTION_AUTO_ANSWER_MS overrides it.
 */
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import type { UserSettings } from '@/types';
import { AutoRunToggleRow } from './AutoRunToggleRow';

const MIN_MINUTES = 5;
const MAX_MINUTES = 240;
const DEFAULT_MINUTES = 15;

interface QuestionTimeoutFieldProps {
  settings: UserSettings | null;
  isSaving: boolean;
  onUpdateSettings: (updates: Partial<UserSettings>) => void;
}

/**
 * Switch and minutes input for the question auto-answer.
 *
 * @param settings - Current user settings. / 現在のユーザー設定
 * @param isSaving - Whether a save is in progress. / 保存中かどうか
 * @param onUpdateSettings - Callback to persist a partial update. / 部分更新を保存するコールバック
 */
export function QuestionTimeoutField({
  settings,
  isSaving,
  onUpdateSettings,
}: QuestionTimeoutFieldProps) {
  const t = useTranslations('questionTimeoutSettings');
  const enabled = settings?.questionAutoAnswerEnabled ?? true;
  const serverMinutes = settings?.questionAutoAnswerMinutes ?? DEFAULT_MINUTES;
  const envOverride = settings?.questionAutoAnswerMinutesEnvOverride ?? null;
  const label = t('minutesLabel');

  const [localValue, setLocalValue] = useState<number | ''>(serverMinutes);
  const [rangeError, setRangeError] = useState(false);
  useEffect(() => {
    setLocalValue(serverMinutes);
  }, [serverMinutes]);

  // NOTE: Out-of-range values are refused, not clamped — the user asked for a
  // wait the backend would not keep, so nothing is sent and the saved value returns.
  const commit = () => {
    const valid =
      localValue !== '' &&
      Number.isInteger(localValue) &&
      localValue >= MIN_MINUTES &&
      localValue <= MAX_MINUTES;
    if (!valid) {
      setRangeError(true);
      setLocalValue(serverMinutes);
      return;
    }
    setRangeError(false);
    if (localValue !== serverMinutes) onUpdateSettings({ questionAutoAnswerMinutes: localValue });
  };

  return (
    <>
      <AutoRunToggleRow
        label={t('toggleLabel')}
        description={t('toggleDescription')}
        checked={enabled}
        disabled={isSaving}
        onToggle={() => onUpdateSettings({ questionAutoAnswerEnabled: !enabled })}
      />
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-medium text-zinc-900 dark:text-zinc-50">{label}</h3>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">{t('minutesDescription')}</p>
          {envOverride !== null && (
            <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
              {t('envOverride', { value: envOverride })}
            </p>
          )}
          {rangeError && (
            <p role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">
              {t('rangeError', { min: MIN_MINUTES, max: MAX_MINUTES })}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={MIN_MINUTES}
            max={MAX_MINUTES}
            aria-label={label}
            value={localValue}
            disabled={envOverride !== null}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '') {
                setLocalValue('');
                return;
              }
              const num = Number(raw);
              if (Number.isNaN(num)) return;
              setLocalValue(num);
            }}
            onBlur={commit}
            className="w-20 rounded-lg border border-zinc-300 bg-white px-2 py-1 text-center text-sm text-zinc-900 focus:border-indigo-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-50"
          />
          <span className="text-sm text-zinc-500 dark:text-zinc-400">{t('minutesSuffix')}</span>
          {isSaving && (
            <span className="text-sm text-zinc-500 dark:text-zinc-400">{t('savingSuffix')}</span>
          )}
        </div>
      </div>
    </>
  );
}
