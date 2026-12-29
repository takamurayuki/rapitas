'use client';
/**
 * OpenScreenCard
 *
 * "〜を開いて" (task 2272): moves the main window to the screen and says so, or
 * says it was not found. Changes no data.
 */
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useRapiEnvironment } from '../../float/rapi-environment';
import { NAVIGATE_EVENT } from '../../float/rapi-float-protocol';
import { sendToWindow } from '../../float/tauri-bus';
import { openableTarget, type OpenTarget } from './open-screen-path';

// Outside the component: a remounted card must not move the window again.
const moved = new Set<string>();

// The line for each screen that has no name of its own.
const MOVED_TO = {
  notes: 'movedToNotes',
  goals: 'movedToGoals',
  calendar: 'movedToCalendar',
  knowledge: 'movedToKnowledge',
  concerns: 'movedToConcerns',
  ideas: 'movedToIdeas',
} as const satisfies Record<Exclude<OpenTarget['screen'], 'goal' | 'task'>, string>;

interface Props {
  /** The conversation line's key; one move per line. / 会話の行のキー */
  clientId: string;
  /** Where to go, or null when it cannot be opened. / 開く画面 */
  target?: OpenTarget | null;
}

/**
 * @param props - The line's key and the screen to show / 行のキーと行き先
 */
export function OpenScreenCard({ clientId, target }: Props) {
  const t = useTranslations('rapiAvatar.open');
  const router = useRouter();
  const floating = !!useRapiEnvironment()?.floating;
  const open = openableTarget(target);
  const path = open?.path;

  useEffect(() => {
    if (!path || moved.has(clientId)) return;
    moved.add(clientId);
    // Her own window is an overlay: pushing there would move the overlay.
    if (floating) sendToWindow('main', NAVIGATE_EVENT, path);
    else router.push(path);
  }, [clientId, floating, path, router]);

  const detail = !open
    ? t('missingHint')
    : open.screen === 'goal' || open.screen === 'task'
      ? t('movedToItem', { name: open.name ?? '' })
      : t(MOVED_TO[open.screen]);

  return (
    <p
      data-open-missing={open ? undefined : true}
      className="px-3 py-2.5 text-sm leading-relaxed text-zinc-800 dark:text-zinc-200"
    >
      <strong>{t(open ? 'opened' : 'missing')}</strong>
      <span className="mt-0.5 block text-xs text-zinc-600 dark:text-zinc-400">{detail}</span>
    </p>
  );
}
