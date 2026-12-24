'use client';
/**
 * GoalStudySettingsForm
 *
 * Edits one goal's result kinds (pass line, maximum) and fields. The save
 * replaces the whole config, so it stays off until the stored one was read and
 * sends every kept item's id back. Not responsible for the summary.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { apiErrorMessage } from '../../_hooks/goals-api';
import { goalStudyApi, isQueued, type StudyConfig } from '../../_hooks/goal-study-api';

/** `row` is a screen-only key; inputs stay strings so a blank is not read as 0. */
interface KindDraft {
  row: string;
  id?: string;
  name: string;
  passingScore: string;
  maxScore: string;
}
interface FieldDraft {
  row: string;
  id?: string;
  name: string;
}
interface Draft {
  kinds: KindDraft[];
  fields: FieldDraft[];
}

const toDraft = (config: StudyConfig): Draft => ({
  kinds: config.kinds.map((k) => ({
    row: k.id,
    id: k.id,
    name: k.name,
    passingScore: String(k.passingScore),
    maxScore: String(k.maxScore),
  })),
  fields: config.fields.map((f) => ({ row: f.id, id: f.id, name: f.name })),
});

const input =
  'rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100';
const button =
  'rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-transparent dark:text-zinc-100 dark:hover:bg-zinc-800';
const removeButton =
  'whitespace-nowrap rounded-md border border-red-600 bg-white px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 dark:bg-transparent dark:text-red-400 dark:hover:bg-red-950/40';

/**
 * Renders the settings form.
 *
 * @param goalId - The goal (project) id / ゴールのID
 * @param onSaved - Called after the config was stored / 保存できた後に呼ぶ
 */
export function GoalStudySettingsForm({
  goalId,
  onSaved,
}: {
  goalId: number;
  onSaved: () => void;
}) {
  const t = useTranslations('goals');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [queued, setQueued] = useState(false);
  // Synchronous guard: a second click arrives before `saving` re-renders, and
  // would issue a second set of ids for the new items.
  const inFlight = useRef(false);
  const newRows = useRef(0);

  useEffect(() => {
    let stale = false;
    goalStudyApi
      .config(goalId)
      .then((config) => !stale && setDraft(toDraft(config)))
      .catch(() => !stale && setLoadFailed(true));
    return () => {
      stale = true;
    };
  }, [goalId]);

  const complete =
    !!draft &&
    draft.kinds.every((k) => k.name.trim() && k.passingScore !== '' && k.maxScore !== '') &&
    draft.fields.every((f) => f.name.trim());

  const save = async () => {
    if (!draft || !complete || queued || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const stored = await goalStudyApi.saveConfig(goalId, {
        kinds: draft.kinds.map((k) => ({
          ...(k.id ? { id: k.id } : {}),
          name: k.name,
          passingScore: Number(k.passingScore),
          maxScore: Number(k.maxScore),
        })),
        fields: draft.fields.map((f) => ({ ...(f.id ? { id: f.id } : {}), name: f.name })),
      });
      // A queued save has no ids to show; saving again would create new ones.
      if (isQueued(stored)) setQueued(true);
      else {
        // Take the issued ids: resending a new item without one would orphan its results.
        setDraft(toDraft(stored));
        onSaved();
      }
    } catch (err) {
      setError(apiErrorMessage(err) ?? t('study.settings.saveFailed'));
    }
    inFlight.current = false;
    setSaving(false);
  };

  const newRow = () => `new-${++newRows.current}`;
  const setKind = (row: string, patch: Partial<KindDraft>) =>
    setDraft(
      (d) => d && { ...d, kinds: d.kinds.map((k) => (k.row === row ? { ...k, ...patch } : k)) },
    );
  const setField = (row: string, name: string) =>
    setDraft(
      (d) => d && { ...d, fields: d.fields.map((f) => (f.row === row ? { ...f, name } : f)) },
    );
  const addKind = () => {
    const item = { row: newRow(), name: '', passingScore: '', maxScore: '' };
    setDraft((d) => d && { ...d, kinds: [...d.kinds, item] });
  };
  const addField = () => {
    const item = { row: newRow(), name: '' };
    setDraft((d) => d && { ...d, fields: [...d.fields, item] });
  };

  const number = (kind: KindDraft, key: 'passingScore' | 'maxScore', min: number) => (
    <label className="flex items-center gap-1">
      {t(`study.settings.${key}`)}
      <input
        type="number"
        min={min}
        aria-label={t(`study.settings.${key}`)}
        value={kind[key]}
        onChange={(e) => setKind(kind.row, { [key]: e.target.value })}
        className={`${input} w-20`}
      />
    </label>
  );

  return (
    <div className="space-y-2 text-sm text-zinc-700 dark:text-zinc-200">
      {draft && (
        // The response replaces the draft, so an edit made while saving would be lost.
        <fieldset disabled={saving} className="min-w-0 space-y-2">
          {draft.kinds.map((kind) => (
            <div key={kind.row} className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1">
                {t('study.settings.kindName')}
                <input
                  aria-label={t('study.settings.kindName')}
                  value={kind.name}
                  onChange={(e) => setKind(kind.row, { name: e.target.value })}
                  className={input}
                />
              </label>
              {number(kind, 'passingScore', 0)}
              {number(kind, 'maxScore', 1)}
              <button
                type="button"
                className={removeButton}
                onClick={() => setDraft({ ...draft, kinds: draft.kinds.filter((k) => k !== kind) })}
              >
                {t('study.settings.removeKind')}
              </button>
            </div>
          ))}
          <button type="button" className={button} onClick={addKind}>
            {t('study.settings.addKind')}
          </button>
          <hr className="border-zinc-200 dark:border-zinc-700" />
          {draft.fields.map((field) => (
            <div key={field.row} className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1">
                {t('study.settings.fieldName')}
                <input
                  aria-label={t('study.settings.fieldName')}
                  value={field.name}
                  onChange={(e) => setField(field.row, e.target.value)}
                  className={input}
                />
              </label>
              <button
                type="button"
                className={removeButton}
                onClick={() =>
                  setDraft({ ...draft, fields: draft.fields.filter((f) => f !== field) })
                }
              >
                {t('study.settings.removeField')}
              </button>
            </div>
          ))}
          <div>
            <button type="button" className={`${button} whitespace-nowrap`} onClick={addField}>
              {t('study.settings.addField')}
            </button>
          </div>
        </fieldset>
      )}
      <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('study.settings.removedNote')}</p>
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => void save()}
          disabled={!complete || saving || queued}
          className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('study.settings.save')}
        </button>
      </div>
      {queued && (
        <p role="status" className="font-semibold text-amber-700 dark:text-amber-400">
          {t('study.queued.title')}
        </p>
      )}
      {(loadFailed || error) && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {error ?? t('study.settings.loadFailed')}
        </p>
      )}
    </div>
  );
}
