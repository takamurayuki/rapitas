'use client';
/**
 * RoadmapMaterialPlan
 *
 * The steps of a certification plan in order, each with the materials it uses,
 * what counts as done and its date, followed by the milestones. Display only.
 */
import { useTranslations } from 'next-intl';
import type { Milestone, Step } from './roadmap.types';

interface RoadmapMaterialPlanProps {
  steps: Step[];
  milestones?: Milestone[];
}

/**
 * @param steps - The drafted steps / 下書きのステップ
 * @param milestones - The drafted milestones, if any / 下書きの節目
 */
export function RoadmapMaterialPlan({ steps, milestones = [] }: RoadmapMaterialPlanProps) {
  const t = useTranslations('rapiAvatar.roadmap.materials');

  return (
    <>
      <section className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-700">
        <h4 className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">{t('steps')}</h4>
        <ol className="max-h-64 divide-y divide-zinc-200 overflow-y-auto dark:divide-zinc-700">
          {steps.map((step, i) => (
            <li key={`${i}-${step.title}`} className="space-y-0.5 py-1.5">
              <span className="block text-[11px] font-semibold text-zinc-800 dark:text-zinc-100">
                {i + 1}. {step.title}
              </span>
              {!!step.materialNames?.length && (
                <span className="block text-[10px] text-zinc-600 dark:text-zinc-300">
                  {t('uses', { names: step.materialNames.join('、') })}
                </span>
              )}
              {!!step.acceptanceCriteria?.length && (
                <span className="block rounded bg-zinc-50 px-2 py-1 text-[10px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                  {t('done', { done: step.acceptanceCriteria.join(' / ') })}
                </span>
              )}
              {step.dueDate && (
                <span className="block text-[10px] text-zinc-500 dark:text-zinc-400">
                  {t('due', { date: step.dueDate })}
                </span>
              )}
            </li>
          ))}
        </ol>
      </section>
      {milestones.length > 0 && (
        <section className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-700">
          <h4 className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
            {t('milestones')}
          </h4>
          <ul>
            {milestones.map((m, i) => (
              <li key={`${i}-${m.name}`} className="text-[10px] text-zinc-600 dark:text-zinc-300">
                {[m.dueDate, m.name].filter(Boolean).join(' ')}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
