/**
 * useHomeLabels
 *
 * Pins the label loading, scoping and out-of-scope clearing that used to live
 * inside HomeClientPage.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { Theme } from '@/types';
import { useHomeLabels } from '../useHomeLabels';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://localhost:3001' }));

const LABELS = [
  { id: 1, name: 'a', categoryId: 10 },
  { id: 2, name: 'b', categoryId: 20 },
];
const THEMES = [{ id: 5, categoryId: 20 }] as unknown as Theme[];

function stubFetch(impl: () => Promise<unknown>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const okResponse = (body: unknown) => () =>
  Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

function renderLabels(
  overrides: Partial<Parameters<typeof useHomeLabels>[0]> = {},
  setLabelFilter = vi.fn(),
) {
  const params = {
    themes: THEMES,
    themeFilter: null,
    categoryFilter: null,
    labelFilter: null,
    setLabelFilter,
    ...overrides,
  };
  return renderHook(() => useHomeLabels(params));
}

const ids = (labels: { id: number }[]) => labels.map((l) => l.id);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useHomeLabels', () => {
  it('returns every label when no theme or category is selected', async () => {
    const fetchMock = stubFetch(okResponse(LABELS));
    const { result } = renderLabels();
    await waitFor(() => expect(ids(result.current)).toEqual([1, 2]));
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3001/labels');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('scopes labels to the selected category', async () => {
    stubFetch(okResponse(LABELS));
    const { result } = renderLabels({ categoryFilter: 10 });
    await waitFor(() => expect(ids(result.current)).toEqual([1]));
  });

  it("prefers the selected theme's category over the category filter", async () => {
    stubFetch(okResponse(LABELS));
    const { result } = renderLabels({ themeFilter: 5, categoryFilter: 10 });
    await waitFor(() => expect(ids(result.current)).toEqual([2]));
  });

  it('clears a label filter that is outside the current scope', async () => {
    stubFetch(okResponse(LABELS));
    const setLabelFilter = vi.fn();
    renderLabels({ categoryFilter: 10, labelFilter: 2 }, setLabelFilter);
    await waitFor(() => expect(setLabelFilter).toHaveBeenCalledWith(null));
  });

  it.each([
    ['a rejected request', () => Promise.reject(new Error('offline'))],
    ['an error status', () => Promise.resolve({ ok: false, json: () => Promise.resolve(LABELS) })],
    ['a non-array body', okResponse({ error: 'x' })],
  ])('returns no labels after %s', async (_name, impl) => {
    const fetchMock = stubFetch(impl);
    const { result } = renderLabels();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await Promise.resolve();
    expect(result.current).toEqual([]);
  });
});
