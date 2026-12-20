'use client';
// concept-chip

import { useState } from 'react';
import { Button } from '@/components/ui/button/Button';
import { Input } from '@/components/ui/input';
import { MUTED } from './wizard-ui';

interface ConceptChipProps {
  /** The user's own words about what they want to build. / 題材 */
  concept: string;
  /** Saves an edit and re-fetches proposals. / 編集を確定して再提案 */
  onChange: (next: string) => void;
}

/**
 * The concept, shown on every option screen with an edit affordance.
 *
 * NOTE: the concept is what the proposed options are derived from, so it has to
 * stay visible and correctable. Hiding it would leave the user unable to tell
 * why a set of options appeared, or to steer it without restarting the wizard.
 *
 * Renders nothing when the user entered no concept — that path is the original
 * wizard, and an empty chip would imply something was lost.
 */
export function ConceptChip({ concept, onChange }: ConceptChipProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(concept);

  if (!concept.trim() && !editing) return null;

  const commit = () => {
    setEditing(false);
    const next = draft.trim();
    if (next !== concept.trim()) onChange(next);
  };

  return (
    <div className="mb-5 flex flex-wrap items-center gap-2.5 rounded-lg border border-zinc-200 px-3 py-2.5 dark:border-zinc-800">
      <span className={`shrink-0 text-xs ${MUTED}`}>お題</span>
      {editing ? (
        <>
          <Input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              if (e.key === 'Escape') {
                setDraft(concept);
                setEditing(false);
              }
            }}
            aria-label="お題"
            autoFocus
            className="h-8 min-w-[200px] flex-1"
          />
          <Button variant="outline" size="sm" onClickAction={commit}>
            反映
          </Button>
        </>
      ) : (
        <>
          <span className="min-w-[180px] flex-1 text-[13px] leading-relaxed">{concept}</span>
          <Button
            variant="outline"
            size="sm"
            onClickAction={() => {
              setDraft(concept);
              setEditing(true);
            }}
          >
            変更
          </Button>
        </>
      )}
    </div>
  );
}
