'use client';
/**
 * notes/page
 *
 * Full-page Notes + AI view. Replaces the floating NoteModal — same tab
 * structure (ノート / AI / 両方) but rendered as a standard Next.js page so
 * the user can navigate here via the sidebar instead of opening a dialog.
 */

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { NotebookTabs, Sparkles, Columns2, ArrowLeftRight, NotebookPen } from 'lucide-react';
import {
  useEnsureNotesLoaded,
  useNoteStore,
  type ModalTab,
  type SplitNoteSide,
} from '@/stores/note-store';
import NoteTabContent from '@/components/note/note-tab-content';
import AITabContent from '@/components/note/ai-tab-content';
import { NoteMigrationBanner, useNoteMigration } from '@/components/note/migration';
import { NoteOrganizeBar, useNoteOrganize } from '@/components/note/organize';

export default function NotesPage() {
  const t = useTranslations('notes');
  const { notes, currentNoteId, createNote, onOpenEmpty } = useNoteStore();
  // A fresh list each time the page opens: the phone may have written since.
  useEnsureNotesLoaded(0);
  // Until this browser's notes are on the server the page keeps showing them
  // as before, with the migration band above (design §5.3 step 7).
  const migration = useNoteMigration();
  // 「フォルダに整理」 and the latest run (nav78 §3.7).
  const organize = useNoteOrganize();

  const TABS: { id: ModalTab; label: string; icon: React.ElementType }[] = [
    { id: 'note', label: t('common.note'), icon: NotebookTabs },
    { id: 'ai', label: 'AI', icon: Sparkles },
    { id: 'split', label: t('common.split'), icon: Columns2 },
  ];

  const [activeTab, setActiveTab] = useState<ModalTab>('note');
  const [splitNoteSide, setSplitNoteSide] = useState<SplitNoteSide>('right');

  const currentNote = notes.find((n) => n.id === currentNoteId);

  const handleTabChange = (tab: ModalTab) => {
    setActiveTab(tab);
    // NOTE: onOpenEmpty, not createNote: on the server an empty page shows its
    // empty state rather than writing a blank note for every tab switch.
    if ((tab === 'note' || tab === 'split') && notes.length === 0) onOpenEmpty();
  };

  return (
    <div className="flex flex-col h-[calc(100vh-4rem)] bg-white dark:bg-zinc-950">
      {/* Page header — white, distinguished from the app header by a stronger border */}
      <div className="flex items-center justify-between px-5 py-3 bg-white dark:bg-zinc-900 border-b-2 border-zinc-200 dark:border-zinc-700 shrink-0">
        {/* Title */}
        <div className="flex items-center gap-2.5">
          <NotebookPen className="w-5 h-5 text-indigo-500 shrink-0" />
          <h1 className="text-base font-semibold text-zinc-800 dark:text-zinc-100">
            {t('page.headerTitle')}
          </h1>
        </div>

        {/* Right: swap button (split only) + segmented tab control */}
        <div className="flex items-center gap-2">
          {activeTab === 'split' && (
            <button
              onClick={() => setSplitNoteSide((s) => (s === 'right' ? 'left' : 'right'))}
              className="p-2 text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-lg transition-colors"
              title={
                splitNoteSide === 'right' ? t('common.swapNoteLeft') : t('common.swapNoteRight')
              }
              aria-label={t('common.swapAriaLabel')}
            >
              <ArrowLeftRight className="w-4 h-4" />
            </button>
          )}
          <div className="flex items-center bg-zinc-100 dark:bg-zinc-800 rounded-lg p-1">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => handleTabChange(id)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-all ${
                  activeTab === id
                    ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-zinc-50 shadow-sm'
                    : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                }`}
              >
                <Icon className="w-4 h-4" />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      <NoteMigrationBanner migration={migration} />
      <NoteOrganizeBar organize={organize} />

      {/* Tab body */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {activeTab === 'note' ? (
          <NoteTabContent currentNote={currentNote} onCreateNote={createNote} />
        ) : activeTab === 'ai' ? (
          <AITabContent />
        ) : (
          <div className="flex h-full w-full">
            {splitNoteSide === 'right' ? (
              <>
                <div className="flex-1 min-w-0 border-r border-zinc-200 dark:border-zinc-700">
                  <AITabContent />
                </div>
                <div className="flex-1 min-w-0">
                  <NoteTabContent currentNote={currentNote} onCreateNote={createNote} />
                </div>
              </>
            ) : (
              <>
                <div className="flex-1 min-w-0 border-r border-zinc-200 dark:border-zinc-700">
                  <NoteTabContent currentNote={currentNote} onCreateNote={createNote} />
                </div>
                <div className="flex-1 min-w-0">
                  <AITabContent />
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
