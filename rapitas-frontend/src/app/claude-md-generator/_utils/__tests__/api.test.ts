/**
 * api.test
 *
 * Pins that proposal generation calls the backend window, not a Next.js route:
 * the static-export desktop build has no /api/* routes.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { proposeApps } from '../api';
import { API_BASE_URL } from '@/utils/api';
import type { AppAnswers } from '../../_types/types';

const t = (key: string) => key;
const answers = {
  genre: 'game',
  subs: ['puzzle'],
  elements: ['ai'],
  platform: 'web',
  scale: 'small',
  priority: 'speed',
} as unknown as AppAnswers;

const respond = (status: number, body: unknown) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

afterEach(() => vi.restoreAllMocks());

describe('proposeApps', () => {
  it('posts the resolved labels to the backend window', async () => {
    const fetchSpy = respond(200, { proposals: [] });

    await proposeApps(t, answers);

    expect(fetchSpy).toHaveBeenCalledWith(`${API_BASE_URL}/ai/claude-md/generate-proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        genre: 'genre_game',
        subs: 'sub_game_puzzle',
        elems: 'elem_ai',
        plat: 'plat_web',
        scale: 'scale_small',
        prio: 'prio_speed',
      }),
    });
  });

  it('keeps throwing the translated message when the backend answers 500', async () => {
    respond(500, { error: 'server_error' });

    await expect(proposeApps(t, answers)).rejects.toThrow('proposalGenerateFailed');
  });
});
