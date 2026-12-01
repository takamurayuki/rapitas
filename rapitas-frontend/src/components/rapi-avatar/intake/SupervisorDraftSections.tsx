'use client';
/**
 * SupervisorDraftSections
 *
 * The supervisor-grade half of a draft card (task 1604): the purpose quoted
 * from the request, the background facts, what to do, what is out of scope,
 * the cautions, the two criteria every such task carries (locked: they are
 * not on the editable list, so they cannot be removed), similar tasks with
 * links, and the dependency and priority proposals with their reasons.
 *
 * Draws only; the dependency field edits through `onEdit`.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { LockKeyhole } from 'lucide-react';
import type { EditableDraft, SupervisorSections } from './task-draft-types';

interface Props {
  sections: SupervisorSections;
  edited: EditableDraft;
  onEdit: (patch: Partial<EditableDraft>) => void;
}

/** Headered, per the task-link rule. */
const taskHref = (id: number) => `/tasks/${id}?showHeader=true`;

function Block({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{title}</p>
      <ul className="list-inside list-disc text-[11px] text-zinc-700 dark:text-zinc-200">
        {items.map((item, i) => (
          <li key={`${title}-${i}`}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Parse "1600, 1588" into ids; anything that is not a positive integer is dropped.
 *
 * @param text - What the person typed / 入力された文字列
 * @returns Unique task ids / タスクID
 */
export function parseTaskIds(text: string): number[] {
  const ids = text
    .normalize('NFKC')
    .split(/[\s,、]+/)
    .map((s) => s.replace(/^#/, ''))
    .filter((s) => /^\d+$/.test(s))
    .map(Number)
    .filter((n) => n > 0);
  return [...new Set(ids)];
}

/**
 * @param props - The sections, the edited draft and the edit callback
 */
export function SupervisorDraftSections({ sections, edited, onEdit }: Props) {
  const t = useTranslations('rapiSupervisor.draft');
  // The typed text is kept as typed, so a separator survives while the next
  // id is still being written; only the parsed ids go to the draft.
  const [depsText, setDepsText] = useState((edited.dependsOn ?? []).join(', '));
  return (
    <div className="space-y-2" data-testid="supervisor-sections">
      <div>
        <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{t('purpose')}</p>
        <p className="text-[11px] text-zinc-700 dark:text-zinc-200">{sections.purpose}</p>
      </div>
      <Block title={t('background')} items={sections.background} />
      <Block title={t('doItems')} items={sections.doItems} />
      <Block title={t('outOfScope')} items={sections.outOfScope} />
      <Block title={t('cautions')} items={sections.cautions} />

      <div className="rounded-md bg-zinc-100 p-2 dark:bg-zinc-800">
        <p className="text-[11px] font-medium text-zinc-600 dark:text-zinc-300">
          {t('fixedCriteria')}
          <span className="ml-1 text-[10px] font-normal text-zinc-400">{t('fixedHint')}</span>
        </p>
        <ul className="space-y-0.5">
          {sections.fixedCriteria.map((c) => (
            <li
              key={c}
              data-fixed-criterion
              className="flex items-start gap-1 text-[11px] text-zinc-700 dark:text-zinc-200"
            >
              <LockKeyhole className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
              {c}
            </li>
          ))}
        </ul>
      </div>

      {sections.similar.length > 0 && (
        <div>
          <p className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">{t('similar')}</p>
          <ul className="space-y-0.5 text-[11px]">
            {sections.similar.map((s) => (
              <li key={s.id}>
                <a href={taskHref(s.id)} className="text-indigo-600 underline dark:text-indigo-400">
                  #{s.id} {s.title}
                </a>
                <span className="ml-1 text-zinc-400">
                  （{s.status}）{s.reason}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-[10px] text-zinc-400">
        {t('priorityReason', { reason: sections.priority.reason })}
      </p>

      <label className="block space-y-1">
        <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
          {t('dependsOn')}
        </span>
        <input
          aria-label={t('dependsOn')}
          className="w-full rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100"
          value={depsText}
          onChange={(e) => {
            setDepsText(e.target.value);
            onEdit({ dependsOn: parseTaskIds(e.target.value) });
          }}
        />
        {sections.dependsOn.map((d) => (
          <span key={d.id} className="block text-[10px] text-zinc-400">
            #{d.id} {d.title}: {d.reason}
          </span>
        ))}
      </label>
    </div>
  );
}
