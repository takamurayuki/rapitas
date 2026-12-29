'use client';
/**
 * NoteProposalCard
 *
 * "図で解説してノートにまとめて" as a card: the title, where it would be saved,
 * the whole text with its diagrams, and one button. Nothing is saved until the
 * person presses it; once saved, only that record remains.
 */
import { useTranslations } from 'next-intl';
import { MarkdownView } from '@/components/markdown/MarkdownView';
import type { NoteRequest } from '../../panel/conversation/conversation-types';
import { NoteGoalChoice } from './NoteGoalChoice';
import { useNoteProposal } from './use-note-proposal';

const SEPARATOR = '\n\n---\n\n';

/**
 * The draft as the card shows it: the text first, the sources last. Only the
 * preview is reordered; what is saved is the draft's content untouched.
 *
 * @param content - The draft's content: sources, separator, body / 下書きの本文
 * @returns Body then sources, or the content as is without a separator / 表示用の並び
 */
export function previewOrder(content: string): string {
  const at = content.indexOf(SEPARATOR);
  if (at < 0) return content;
  return `${content.slice(at + SEPARATOR.length)}\n\n${content.slice(0, at)}`;
}

interface Props {
  /** The conversation line's key; the draft is kept under it. / 会話の行のキー */
  clientId: string;
  /** The sentence routed here. / 振り分けられた文 */
  handedOver?: string;
  /** What the note is written from. / ノートの材料 */
  request: NoteRequest;
}

/**
 * @param props - The line's key, the sentence and the material / 行のキー・依頼文・材料
 */
export function NoteProposalCard({ clientId, handedOver = '', request }: Props) {
  const t = useTranslations('rapiAvatar.note');
  const { state, save, choose } = useNoteProposal(clientId, handedOver, request);

  if (state.phase === 'drafting') {
    return <p className="px-3 py-2 text-xs text-zinc-600 dark:text-zinc-400">{t('drafting')}</p>;
  }
  if (state.phase === 'draftFailed') {
    return (
      <p className="px-3 py-2 text-xs text-red-600 dark:text-red-400">
        {t(state.diagramMissing ? 'diagramMissing' : 'draftFailed')}
      </p>
    );
  }
  if (state.phase === 'saved') {
    return (
      <p data-note-saved className="px-3 py-2 text-[13px] text-zinc-800 dark:text-zinc-200">
        <strong>{t('savedStrong')}</strong> {t('savedHint')}
      </p>
    );
  }

  const { draft, themeName } = state;
  const destination = draft.themeId === null ? t('unfiled') : (themeName ?? t('goalTheme'));
  return (
    <article className="text-zinc-800 dark:text-zinc-100">
      <header className="border-b border-zinc-200 px-3 py-2 dark:border-zinc-700">
        <div className="text-xs text-zinc-600 dark:text-zinc-400">{t('heading')}</div>
        <h3 className="text-base font-semibold">{draft.title}</h3>
        <div className="mt-1 text-xs">
          <span className="text-zinc-600 dark:text-zinc-400">{t('destination')}</span>
          <span className="inline-block rounded-md border border-zinc-300 px-2 dark:border-zinc-600">
            {destination}
          </span>
        </div>
        {draft.goalCandidates && (
          <NoteGoalChoice
            candidates={draft.goalCandidates}
            disabled={state.phase === 'saving'}
            onChoose={choose}
          />
        )}
      </header>
      <div
        role="region"
        aria-label={t('preview')}
        // NOTE: a scrolling box must take focus, or keyboard users cannot read past the fold.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        className="h-[210px] overflow-y-auto border-b border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-700 dark:bg-zinc-800/50"
      >
        <MarkdownView content={previewOrder(draft.content)} density="note" />
      </div>
      {state.saveFailed && (
        <p className="px-3 pt-2 text-xs text-red-600 dark:text-red-400">{t('saveFailed')}</p>
      )}
      <footer className="flex items-center gap-2 px-3 py-2">
        <small className="text-[11px] text-zinc-600 dark:text-zinc-400">{t('notYet')}</small>
        <button
          type="button"
          onClick={save}
          disabled={state.phase === 'saving'}
          className="ml-auto shrink-0 rounded-md bg-indigo-600 px-3.5 py-1.5 text-sm text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(state.phase === 'saving' ? 'saving' : 'save')}
        </button>
      </footer>
    </article>
  );
}
