/**
 * useNoteOrganize
 *
 * State of 「フォルダに整理」 on the notes page (nav78 §3.7): the latest run
 * read when the page opens, a run started by the user, its result, and the
 * refusal while another run is in progress. After a run the note list is
 * reloaded so the moves show.
 *
 * Not responsible for display — see NoteOrganizeBar.
 */
import { useCallback, useEffect, useState } from 'react';
import { useNoteStore } from '@/stores/note-store';
import {
  NoteOrganizeError,
  noteOrganizeApi,
  type NoteOrganizeApi,
  type OrganizeResult,
  type OrganizeRun,
} from './note-organize-api';

/** Why the last attempt did not give a result. */
export type NoteOrganizeFailure = 'busy' | 'failed';

/** What the notes page needs from the organizer. */
export interface NoteOrganizeState {
  running: boolean;
  result: OrganizeResult | null;
  lastRun: OrganizeRun | null;
  failure: NoteOrganizeFailure | null;
  organize: () => Promise<void>;
  dismiss: () => void;
}

/**
 * The organizer state for the notes page.
 *
 * @param api - The calls (tests pass a fake) / API（テストでは差し替え）
 * @returns The state and actions / 状態と操作
 */
export function useNoteOrganize(api: NoteOrganizeApi = noteOrganizeApi): NoteOrganizeState {
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<OrganizeResult | null>(null);
  const [lastRun, setLastRun] = useState<OrganizeRun | null>(null);
  const [failure, setFailure] = useState<NoteOrganizeFailure | null>(null);

  const refreshLast = useCallback(async () => {
    try {
      setLastRun(await api.latest());
    } catch {
      // The previous run is a hint; the page works without it.
    }
  }, [api]);

  useEffect(() => {
    void refreshLast();
  }, [refreshLast]);

  const organize = useCallback(async () => {
    setRunning(true);
    setFailure(null);
    // NOTE: the previous result card closes as the new run starts (review
    // stage2-C should-fix), so a refusal or failure is never shown beside an
    // older success as if it were this run's.
    setResult(null);
    try {
      const next = await api.run();
      setResult(next);
      if (next.moved.length > 0) void useNoteStore.getState().loadNotes();
    } catch (error) {
      const busy = error instanceof NoteOrganizeError && error.code === 'organize_running';
      setFailure(busy ? 'busy' : 'failed');
    } finally {
      setRunning(false);
      void refreshLast();
    }
  }, [api, refreshLast]);

  const dismiss = useCallback(() => {
    setResult(null);
    setFailure(null);
  }, []);

  return { running, result, lastRun, failure, organize, dismiss };
}
