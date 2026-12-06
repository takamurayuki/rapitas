'use client';

/**
 * NoteReferenceChips
 *
 * Under one of ラピ's replies: the notes she was given for it, headed
 * 「回答時に渡したノート」 (nav78 design §2.5 — what the code knows is which
 * notes were passed, not which were used, so it never says 参照した/使った).
 * A chip opens the note on the notes page — in the main window when the
 * chips sit in ラピ's own desktop window; a note that is gone or in another
 * workspace (the server answers 404) turns into 「参照できないノート」 and
 * does not navigate.
 * Not responsible for parsing — see note-references.ts.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { useRouter } from 'next/navigation';
import { API_BASE_URL } from '@/utils/api';
import { useNoteStore } from '@/stores/note-store';
import type { NoteReference } from './note-references';
import { useRapiEnvironment } from '@/components/rapi-avatar/float/rapi-environment';
import { OPEN_NOTE_EVENT } from '@/components/rapi-avatar/float/rapi-float-protocol';
import { sendToWindow } from '@/components/rapi-avatar/float/tauri-bus';

type ChipState = 'idle' | 'checking' | 'unavailable';

/**
 * Whether the note can be opened in this workspace.
 *
 * @param noteId - The note / ノートID
 * @returns 'ok', 'missing' (404) or 'error' (anything else) / 開けるか
 */
export async function checkNote(noteId: string): Promise<'ok' | 'missing' | 'error'> {
  try {
    const res = await fetch(`${API_BASE_URL}/notes/${encodeURIComponent(noteId)}`);
    if (res.ok) return 'ok';
    return res.status === 404 ? 'missing' : 'error';
  } catch {
    return 'error';
  }
}

function Chip({ reference }: { reference: NoteReference }) {
  const t = useTranslations('copilot.noteRefs');
  const router = useRouter();
  // In her own desktop window (Tauri), this router would load the notes page
  // into the transparent overlay; the main window opens it instead.
  const floating = useRapiEnvironment()?.floating === true;
  const [state, setState] = useState<ChipState>('idle');

  const open = async () => {
    if (state !== 'idle') return;
    setState('checking');
    const result = await checkNote(reference.noteId);
    if (result === 'missing') {
      setState('unavailable');
      return;
    }
    setState('idle');
    if (result !== 'ok') return;
    if (floating) {
      sendToWindow('main', OPEN_NOTE_EVENT, reference.noteId);
      return;
    }
    // The notes page shows the store's current note, so select it before going there.
    useNoteStore.getState().setCurrentNote(reference.noteId);
    router.push('/notes');
  };

  if (state === 'unavailable') {
    return (
      <span
        className="inline-flex max-w-[16rem] items-center rounded-full border border-zinc-200 px-2 py-0.5 text-[11px] text-zinc-400 line-through dark:border-zinc-700 dark:text-zinc-500"
        title={reference.title}
      >
        {t('unavailable')}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={open}
      disabled={state === 'checking'}
      title={reference.title}
      className="inline-flex max-w-[16rem] items-center truncate rounded-full border border-indigo-200 bg-white px-2 py-0.5 text-[11px] text-indigo-700 hover:bg-indigo-50 disabled:opacity-60 dark:border-indigo-800 dark:bg-zinc-900 dark:text-indigo-300 dark:hover:bg-indigo-900/40"
    >
      <span className="truncate">{reference.title || t('untitled')}</span>
    </button>
  );
}

/**
 * The heading and one chip per note; nothing when there are none.
 *
 * @param references - The notes passed for the reply / 回答時に渡したノート
 */
export function NoteReferenceChips({ references }: { references?: NoteReference[] }) {
  const t = useTranslations('copilot.noteRefs');
  if (!references || references.length === 0) return null;
  return (
    <div className="mt-2" data-testid="note-reference-chips">
      <div className="mb-1 text-[11px] text-zinc-500 dark:text-zinc-400">{t('heading')}</div>
      <div className="flex flex-wrap gap-1">
        {references.map((r) => (
          <Chip key={r.noteId} reference={r} />
        ))}
      </div>
    </div>
  );
}
