'use client';
/**
 * TaskRoadmap
 *
 * Talking something over with ラピ until it is a set of tasks.
 *
 * Two rounds, not a conversation. She has no memory between messages, so
 * the first round asks everything it needs at once — two to four choices
 * and a recommendation, the same rule the workflow's own `question.md`
 * follows — and the second round is handed the answers and plans against
 * them.
 *
 * It was one round until the answers were found to change nothing: the plan
 * was already drafted when the questions were answered, so whichever option
 * was picked, the same tasks were created and the choice reached only the
 * note. Hence `refine`, and hence no create button while questions are
 * unanswered — offering to create the sketch is what made the interview
 * decorative.
 *
 * Nothing is created until the plan has been read. The draft call writes
 * nothing at all, and the commit call runs no model: what gets made is what
 * was on screen. That split is why a model is allowed to invent the plan in
 * the first place.
 *
 * The closing note is written here rather than on the server. Notes in this
 * app live in the browser's own storage with no table behind them, so the
 * client composes it from the goal, the answers and the tasks that were
 * created — which is also the only place all three are known at once.
 */
import { useTranslations } from 'next-intl';
import { useRoadmap, type Placement } from './use-roadmap';
import { RoadmapQuestions } from './RoadmapQuestions';
import { RoadmapPlanList } from './RoadmapPlanList';
import { RoadmapMaterials } from './RoadmapMaterials';
import { RoadmapMaterialPlan } from './RoadmapMaterialPlan';

export interface TaskRoadmapProps {
  /** What the user asked for, handed over by the single input. */
  handedOver?: string;
}

export function TaskRoadmap({ handedOver }: TaskRoadmapProps = {}) {
  const t = useTranslations('rapiAvatar.roadmap');
  const {
    draft,
    asked,
    settled,
    answers,
    setAnswers,
    drafting,
    committing,
    committed,
    failure,
    unavailable,
    unanswered,
    refine,
    commit,
    retry,
    findings,
    researching,
    research,
  } = useRoadmap(handedOver);

  const placement = ({ kind, name, category }: Placement) => {
    if (kind === 'none') return t('noProject');
    const mark = category?.kind === 'new' ? t('newCategory') : '';
    const above = category ? `${category.name}${mark} > ` : '';
    return `${above}${name ?? '—'}${kind === 'new' ? t('isNew') : ''}`;
  };
  // A certification plan with materials is laid out so that what it studies
  // with is read before the steps; every other plan is drawn as before.
  const materials = draft?.studyMaterials?.length ? draft.studyMaterials : null;
  const questions = (
    <RoadmapQuestions
      questions={asked}
      answers={answers}
      setAnswers={setAnswers}
      settled={settled}
      density={materials ? 'comfortable' : 'compact'}
    />
  );
  const createClass = materials ? 'ml-auto block text-sm' : 'w-full text-xs';
  // The materials layout is read as a document: 14px body, 12px captions
  // (docs/design/ui-design-language.md §4). The compact layout is unchanged.
  const size = materials
    ? { title: 'text-base', goal: 'text-base', meta: 'text-xs', deadline: 'text-xs' }
    : { title: 'text-xs', goal: 'text-xs', meta: 'text-[11px]', deadline: 'text-[10px]' };

  return (
    <section className="space-y-2 p-2">
      <h3 className={`${size.title} font-semibold text-zinc-700 dark:text-zinc-200`}>
        {materials ? t('materials.title') : t('title')}
      </h3>

      {drafting && <p className="text-[11px] text-zinc-400">{t('thinking')}</p>}
      {unavailable && (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">{t('unavailable')}</p>
      )}
      {/* Which step, and what came back. "It did not work" on its own left
          a real failure undiagnosable: the server had answered fine. */}
      {failure && (
        <div className="space-y-1">
          <p className="text-[11px] text-red-600 dark:text-red-400">
            {t(failure.stage === 'creating' ? 'failedCreating' : 'failedDrafting', {
              detail: failure.detail,
            })}
          </p>
          <button
            type="button"
            onClick={retry}
            disabled={drafting || committing}
            className="rounded-lg border border-zinc-300 px-2 py-1 text-[11px] text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            {t('retry')}
          </button>
        </div>
      )}

      {draft && !committed && (
        <div className="space-y-2">
          <p className={`${size.goal} font-medium text-zinc-800 dark:text-zinc-100`}>
            {draft.goal}
          </p>

          <p className={`${size.meta} text-zinc-500 dark:text-zinc-400`}>
            {materials ? (
              t('materials.placement', {
                theme: placement(draft.themeChoice),
                project: placement(draft.projectChoice),
              })
            ) : (
              <>
                {t('placement')}{' '}
                <strong className="font-semibold text-zinc-900 dark:text-zinc-100">
                  {placement(draft.themeChoice)}
                </strong>
              </>
            )}
          </p>

          {!materials && questions}

          {/* What she worked back from, when the request named a date. */}
          {draft.deadline && (
            <p className={`${size.deadline} text-zinc-500 dark:text-zinc-400`}>
              {materials
                ? t(draft.deadlineFromExam ? 'materials.deadlineFromExam' : 'materials.deadline', {
                    date: draft.deadline,
                  })
                : t('deadline', { date: draft.deadline })}
            </p>
          )}

          {materials ? (
            <>
              {asked.length > 0 && (
                <div className="space-y-1 border-t border-zinc-200 pt-2 dark:border-zinc-700">
                  <h4 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                    {t('materials.answers')}
                  </h4>
                  {questions}
                </div>
              )}
              <RoadmapMaterials materials={materials} />
              <RoadmapMaterialPlan steps={draft.steps} milestones={draft.milestones} />
            </>
          ) : (
            <RoadmapPlanList steps={draft.steps} milestones={draft.milestones} />
          )}

          {/* Only when the goal is a choice between things. Searching takes
              the better part of a minute and reaches outside the machine,
              so it is offered rather than done automatically. */}
          {!unanswered && (draft.comparisonAxes?.length ?? 0) > 0 && (
            <div className="space-y-1 rounded border border-zinc-200 p-1.5 dark:border-zinc-700">
              {findings ? (
                <>
                  <p className="text-[10px] text-zinc-500 dark:text-zinc-400">
                    {t('foundCandidates', { count: findings.candidates.length })}
                  </p>
                  <ul className="space-y-0.5">
                    {findings.candidates.map((c, i) => (
                      // NOTE: Not the URL alone: one page can yield several candidates
                      // (2026-12-22, two job types from one doda.jp page), and the list is
                      // never reordered, so the index keeps the key unique and stable.
                      <li key={`${i}:${c.sourceUrl}`} className="text-[10px]">
                        {/* The source is the link itself: a candidate whose
                            origin cannot be opened is indistinguishable
                            from one that was invented. */}
                        <a
                          href={c.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-indigo-600 hover:underline dark:text-indigo-400"
                        >
                          {c.name}
                        </a>
                        <span className="text-zinc-400">
                          {' '}
                          — {Object.keys(c.values).length}/{draft.comparisonAxes?.length ?? 0}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {findings.unresolvedAxes.length > 0 && (
                    <p className="text-[10px] text-amber-700 dark:text-amber-400">
                      {t('unresolvedAxes', { axes: findings.unresolvedAxes.join(' / ') })}
                    </p>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void research()}
                  disabled={researching}
                  className="w-full rounded-lg border border-zinc-300 px-2 py-1 text-[11px] text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
                >
                  {researching ? t('researching') : t('research')}
                </button>
              )}
            </div>
          )}

          {/* Unanswered questions mean this plan is a sketch. Creating it is
              what made the interview decorative, so that is not offered. */}
          {unanswered ? (
            <button
              type="button"
              onClick={refine}
              disabled={drafting}
              className="w-full rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50"
            >
              {t('refine')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void commit()}
              disabled={committing}
              className={`${createClass} rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white transition-colors hover:bg-indigo-700 disabled:opacity-50`}
            >
              {committing
                ? t('creating')
                : t(materials ? 'materials.create' : 'create', { count: draft.steps.length })}
            </button>
          )}
        </div>
      )}

      {committed && (
        <div className="space-y-1 rounded-lg border border-zinc-200 p-2 dark:border-zinc-700">
          <p className="text-[11px] text-zinc-700 dark:text-zinc-200">
            {t('created', { count: committed.taskIds.length })}
          </p>
          {/* Half a roadmap is worse than none if nobody says which half. */}
          {committed.failedAfter !== null && (
            <p className="text-[10px] text-amber-700 dark:text-amber-400">
              {t('stoppedAfter', { count: committed.failedAfter })}
            </p>
          )}
          <p className="text-[10px] text-zinc-400">{t('noteWritten')}</p>
        </div>
      )}
    </section>
  );
}
