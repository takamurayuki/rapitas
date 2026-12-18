/**
 * useThemeSetup.test
 *
 * Pins how the wizard reports a rejected scaffold: when no category was picked
 * and the backend has no development-mode category to fall back to (the user
 * deleted 開発), the error tells them to pick one instead of a bare failure.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useThemeSetup } from '../useThemeSetup';
import { API_BASE_URL } from '@/utils/api';
import type { AppProposal, GenerateResult } from '../../_types/types';

const t = (key: string) => key;
const proposal = { name: 'app', tagline: 'tag' } as AppProposal;
const result = { claude_md: '# x', scaffold: [] } as unknown as GenerateResult;

const respond = (status: number, body: unknown) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

afterEach(() => vi.restoreAllMocks());

describe('useThemeSetup error reporting', () => {
  it('asks the user to pick a category on category_required', async () => {
    respond(400, { success: false, error: '…', code: 'category_required' });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result));

    expect(hook.current.setupPhase).toBe('error');
    expect(hook.current.setupError).toBe('themeCategoryRequired');
  });

  it('keeps the generic message for other failures', async () => {
    respond(500, { success: false, error: 'boom' });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result));

    expect(hook.current.setupError).toBe('themeCreateError');
  });
});

describe('useThemeSetup request', () => {
  it('posts to the backend window, not a Next.js route', async () => {
    const fetchSpy = respond(200, { success: true, projectPath: 'D:/work/app' });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result));

    expect(fetchSpy).toHaveBeenCalledWith(
      `${API_BASE_URL}/claude-md/setup-theme`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(hook.current.createdThemePath).toBe('D:/work/app');
  });
});

describe('useThemeSetup private repository option', () => {
  const sentBody = (spy: ReturnType<typeof respond>, index = 0) =>
    JSON.parse(String(spy.mock.calls[index]![1]!.body)) as Record<string, unknown>;

  it('sends createRepository only when it was chosen', async () => {
    const fetchSpy = respond(200, { success: true, projectPath: 'D:/work/app' });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result));
    expect(sentBody(fetchSpy)).not.toHaveProperty('createRepository');
    expect(hook.current.repositoryResult).toBeNull();
  });

  it('keeps the repository outcome and clears it on retry', async () => {
    const repository = { status: 'created', url: 'https://github.com/me/app' };
    const fetchSpy = respond(200, { success: true, projectPath: 'D:/work/app', repository });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result, true));
    expect(sentBody(fetchSpy).createRepository).toBe(true);
    expect(hook.current.repositoryResult).toEqual(repository);

    act(() => hook.current.resetSetup());
    expect(hook.current.repositoryResult).toBeNull();
  });

  it('clears the outcome on a full reset', async () => {
    respond(200, { success: true, repository: { status: 'exists', code: 'name_exists' } });
    const { result: hook } = renderHook(() => useThemeSetup(t));

    await act(() => hook.current.createTheme(proposal, result, true));
    expect(hook.current.repositoryResult).not.toBeNull();

    act(() => hook.current.reset());
    expect(hook.current.repositoryResult).toBeNull();
  });
});
