'use client';
/**
 * RoadmapMaterials
 *
 * The books and sites a certification plan studies with, each linked to the
 * page it was found on. Display only.
 */
import { useTranslations } from 'next-intl';
import type { StudyMaterial } from './roadmap.types';

/**
 * @param materials - The materials of the drafted plan / 下書きの教材
 */
export function RoadmapMaterials({ materials }: { materials: StudyMaterial[] }) {
  const t = useTranslations('rapiAvatar.roadmap.materials');
  const heading = t('heading', { count: materials.length });

  return (
    <section
      aria-label={heading}
      className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-700"
    >
      <h4 className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">{heading}</h4>
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-700">
        {materials.map((m) => (
          <li key={m.name} className="py-1">
            <span className="flex flex-wrap items-baseline gap-1.5">
              <a
                href={m.url}
                target="_blank"
                rel="noopener noreferrer"
                title={t('linkTitle')}
                className="text-[11px] font-medium text-indigo-600 underline dark:text-indigo-400"
              >
                {m.name}
              </a>
              <span className="rounded-full border border-zinc-400 px-1.5 text-[10px] text-zinc-600 dark:border-zinc-500 dark:text-zinc-300">
                {t(m.kind)}
              </span>
            </span>
            {m.scope && (
              <span className="block text-[10px] text-zinc-500 dark:text-zinc-400">
                {t('scope', { scope: m.scope })}
              </span>
            )}
            {m.reason && (
              <span className="block text-[10px] text-zinc-500 dark:text-zinc-400">
                {t('reason', { reason: m.reason })}
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="text-[10px] text-zinc-500 dark:text-zinc-400">{t('note')}</p>
    </section>
  );
}
