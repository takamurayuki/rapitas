/**
 * api.test
 *
 * Pins that proposal, document generation and review call the backend windows,
 * not Next.js routes: the static-export desktop build has no /api/* routes.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateClaudeMd, proposeApps, reviewSpec } from '../api';
import { API_BASE_URL } from '@/utils/api';
import type { AppAnswers, AppProposal } from '../../_types/types';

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

describe('generateClaudeMd', () => {
  const proposal = { id: 1, name: 'n' } as unknown as AppProposal;
  const generate = () =>
    generateClaudeMd(t, answers, proposal, undefined, undefined, { users: '50' }, 'answer');

  it('posts the same body to the backend window', async () => {
    const fetchSpy = respond(200, { claude_md: '# C' });

    await expect(generate()).resolves.toEqual({ claude_md: '# C' });

    expect(fetchSpy).toHaveBeenCalledWith(
      `${API_BASE_URL}/claude-md-generator/generate-claude-md`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          genre: 'genre_game',
          subs: 'sub_game_puzzle',
          elems: 'elem_ai',
          plat: 'plat_web',
          scale: 'scale_small',
          prio: 'prio_speed',
          proposal,
          context: { users: '50' },
          reviewAnswers: 'answer',
        }),
      },
    );
  });

  it.each([
    [500, { error: 'x' }],
    [200, { error: 'x' }],
  ])('throws the translated message for %i %o', async (status, body) => {
    respond(status, body);

    await expect(generate()).rejects.toThrow('claudeMdGenerateFailed');
  });
});

describe('reviewSpec', () => {
  const docs = { requirements: 'req', design: 'des', adr: 'adr' };

  it('posts the three documents to the backend window', async () => {
    const result = { findings: [], questions: [], implementable: true };
    const fetchSpy = respond(200, result);

    await expect(reviewSpec(docs)).resolves.toEqual(result);

    expect(fetchSpy).toHaveBeenCalledWith(`${API_BASE_URL}/claude-md/review-spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(docs),
    });
  });

  it.each([
    [500, { error: 'review failed' }],
    [200, { error: 'review failed' }],
  ])('throws for %i %o', async (status, body) => {
    respond(status, body);

    await expect(reviewSpec(docs)).rejects.toThrow('review failed');
  });
});
