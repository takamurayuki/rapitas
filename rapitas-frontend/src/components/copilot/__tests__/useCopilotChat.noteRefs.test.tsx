/**
 * useCopilotChat.noteRefs.test
 *
 * The task consult keeps the notes ラピ was given with her reply (nav78
 * design §2.5): from `references` in the chat response, and from the saved
 * row's `metadata` when the history is reloaded.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { useCopilotChat } from '../useCopilotChat';

const REF = { noteId: 'n1', title: '議事録', updatedAt: '2026-12-06T00:00:00.000Z' };

function server(history: unknown[], chat: Record<string, unknown>) {
  global.fetch = vi.fn((url: string) => {
    const body = String(url).endsWith('/history') ? { messages: history } : chat;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }) as unknown as typeof fetch;
}

beforeEach(() => vi.restoreAllMocks());

describe('useCopilotChat — note references', () => {
  it('keeps the references of a new reply', async () => {
    server([], {
      success: true,
      content: '答え',
      model: 'm',
      tier: 'economy',
      cached: false,
      references: [REF],
    });
    const { result } = renderHook(() => useCopilotChat(7));
    await act(async () => {
      await result.current.sendMessage('ノートを見て');
    });
    const reply = result.current.messages.at(-1)!;
    expect(reply.content).toBe('答え');
    expect(reply.references).toEqual([REF]);
  });

  it('works with a server that sends no references', async () => {
    server([], { success: true, content: '答え', model: 'm', tier: 'economy', cached: true });
    const { result } = renderHook(() => useCopilotChat(7));
    await act(async () => {
      await result.current.sendMessage('質問');
    });
    expect(result.current.messages.at(-1)!.references).toBeUndefined();
  });

  it('restores the references from the history rows', async () => {
    server(
      [
        { id: 1, role: 'user', content: 'q', createdAt: '', metadata: '{}' },
        {
          id: 2,
          role: 'assistant',
          content: 'a',
          createdAt: '',
          metadata: JSON.stringify({ references: [REF] }),
        },
      ],
      {},
    );
    const { result } = renderHook(() => useCopilotChat(7));
    await waitFor(() => expect(result.current.messages).toHaveLength(2));
    expect(result.current.messages[1].references).toEqual([REF]);
  });
});
