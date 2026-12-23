'use client';
/**
 * useNoteProposal
 *
 * The note draft behind one card, and its two requests: the draft, which
 * writes nothing, and the save, sent only when the person presses the button.
 * Not responsible for drawing.
 *
 * NOTE: the state lives in this module, keyed by the conversation line, not in
 * the component. Switching the split pane remounts the card; component state
 * would draft again and, after a save, offer to save the same text twice.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import type { NoteRequest } from '../../panel/conversation/conversation-types';

const logger = createLogger('rapi-note');

/** What `POST /assistant/note/draft` proposes. */
export interface NoteDraft {
  draftId: string;
  title: string;
  content: string;
  themeId: number | null;
}

export type NoteProposalState =
  | { phase: 'drafting' }
  | { phase: 'draftFailed'; diagramMissing: boolean }
  | {
      phase: 'ready' | 'saving' | 'saved';
      draft: NoteDraft;
      goalId?: number;
      themeName?: string;
      saveFailed?: boolean;
    };

const entries = new Map<string, NoteProposalState>();
const listeners = new Set<() => void>();

function put(key: string, state: NoteProposalState): void {
  entries.set(key, state);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Forget every draft. For tests. / 全下書きを破棄（テスト用） */
export function resetNoteProposals(): void {
  entries.clear();
}

function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** The theme's name for the destination line; the save does not wait for it. */
async function readThemeName(key: string, themeId: number): Promise<void> {
  try {
    const res = await fetch(`${API_BASE_URL}/themes/${themeId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { name } = (await res.json()) as { name?: string };
    const now = entries.get(key);
    // Merged into whatever the state is by now: a save may have started.
    if (name && now && 'draft' in now) put(key, { ...now, themeName: name });
  } catch (err) {
    logger.warn({ err, themeId }, 'theme name unreadable');
  }
}

async function draftNote(key: string, text: string, request: NoteRequest): Promise<void> {
  const { conversation, goalId } = request;
  try {
    const res = await postJson('/assistant/note/draft', { text, conversation, goalId });
    const answer = (await res.json()) as { draft?: NoteDraft; error?: string };
    if (!res.ok || !answer.draft) {
      logger.warn({ status: res.status, error: answer.error }, 'note draft refused');
      put(key, { phase: 'draftFailed', diagramMissing: answer.error === 'diagram_missing' });
      return;
    }
    put(key, { phase: 'ready', draft: answer.draft, goalId });
    if (answer.draft.themeId !== null) void readThemeName(key, answer.draft.themeId);
  } catch (err) {
    logger.warn({ err }, 'note draft failed');
    put(key, { phase: 'draftFailed', diagramMissing: false });
  }
}

async function saveNote(key: string): Promise<void> {
  const state = entries.get(key);
  if (state?.phase !== 'ready') return;
  // Marked before the request, so a second press or a remounted card sees it.
  put(key, { ...state, phase: 'saving', saveFailed: false });
  const { draft, goalId } = state;
  let saved = false;
  try {
    const res = await postJson('/assistant/note/commit', {
      confirmed: true,
      draftId: draft.draftId,
      title: draft.title,
      content: draft.content,
      goalId,
    });
    saved = res.ok && ((await res.json()) as { success?: boolean }).success === true;
  } catch (err) {
    logger.warn({ err }, 'note save failed');
  }
  const now = entries.get(key);
  if (now && 'draft' in now) {
    put(key, { ...now, phase: saved ? 'saved' : 'ready', saveFailed: !saved });
  }
}

/**
 * @param key - The conversation line's `clientId` / 会話の行のキー
 * @param text - The request sentence / 依頼文
 * @param request - What the note is written from / ノートの材料
 * @returns The draft's state and the save action / 下書きの状態と保存操作
 */
export function useNoteProposal(key: string, text: string, request: NoteRequest) {
  const state = useSyncExternalStore(
    subscribe,
    () => entries.get(key),
    () => undefined,
  );

  useEffect(() => {
    if (entries.has(key)) return;
    put(key, { phase: 'drafting' });
    void draftNote(key, text, request);
  }, [key, text, request]);

  const save = useCallback(() => void saveNote(key), [key]);

  return { state: state ?? ({ phase: 'drafting' } as const), save };
}
