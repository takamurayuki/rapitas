'use client';
/**
 * NoteGoalChoice
 *
 * The one question under the note card's destination line: which goal the note
 * is for. Not responsible for what a choice does.
 */
import { useTranslations } from 'next-intl';
import type { GoalCandidate } from './use-note-proposal';

interface Props {
  /** The goals to choose from. / 選べるゴール */
  candidates: GoalCandidate[];
  /** True while the note is being saved. / 保存中は true */
  disabled: boolean;
  /** Called with the chosen goal's id. / 選んだゴールの番号を受け取る */
  onChoose: (goalId: number) => void;
}

/**
 * @param props - The candidates, the busy flag and the choice handler / 候補・保存中・選択の処理
 */
export function NoteGoalChoice({ candidates, disabled, onChoose }: Props) {
  const t = useTranslations('rapiAvatar.note');
  return (
    <div
      role="group"
      aria-label={t('goalGroup')}
      className="mt-2 border-t border-dashed border-zinc-300 pt-2 dark:border-zinc-600"
    >
      <p className="mb-1.5 text-xs">{t('goalQuestion')}</p>
      <ul className="flex flex-col gap-1">
        {candidates.map((candidate) => (
          <li key={candidate.goalId}>
            <button
              type="button"
              onClick={() => onChoose(candidate.goalId)}
              disabled={disabled}
              className="w-full rounded-md border border-zinc-300 bg-white px-2 py-1 text-left text-xs hover:bg-zinc-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-900 dark:hover:bg-zinc-800"
            >
              <span className="mr-1.5 text-zinc-600 dark:text-zinc-400">{candidate.goalId}</span>
              {candidate.name}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
