/**
 * page-view-tracker.test
 *
 * Which path changes are counted as opening a screen, and what is sent.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createPageViewTracker, sendPageView, toPageViewPath } from '../page-view-tracker';

/** Feeds path changes to a fresh tracker and returns what it sent. */
function sentFor(...pathnames: string[]): string[] {
  const sent: string[] = [];
  const track = createPageViewTracker((path) => sent.push(path));
  pathnames.forEach(track);
  return sent;
}

afterEach(() => vi.unstubAllGlobals());

describe('page view tracker', () => {
  it('records a visit to a screen once', () => {
    expect(sentFor('/kanban')).toEqual(['/kanban']);
    expect(sentFor('/tasks/123?showHeader=true')).toEqual(['/tasks/[id]']);
    expect(sentFor('/')).toEqual(['/']);
  });

  it('sends once under StrictMode', () => {
    expect(sentFor('/kanban', '/kanban')).toEqual(['/kanban']);
  });

  it('counts a return visit', () => {
    expect(sentFor('/kanban', '/gantt', '/kanban')).toEqual(['/kanban', '/gantt', '/kanban']);
  });

  it('does not count the same page twice', () => {
    expect(sentFor('/kanban?a=1', '/kanban?a=2', '/kanban/', '/kanban#x')).toEqual(['/kanban']);
  });

  it('groups numeric segments', () => {
    expect(sentFor('/tasks/1', '/tasks/2')).toEqual(['/tasks/[id]', '/tasks/[id]']);
    expect(sentFor('/agents/5/settings')).toEqual(['/agents/[id]/settings']);
  });

  it('keeps non-numeric segments', () => {
    expect(toPageViewPath('/tasks/12a')).toBe('/tasks/12a');
    expect(toPageViewPath('/tasks/１２')).toBe('/tasks/１２');
  });

  it('skips popup windows', () => {
    const popups = [
      '/rapi-float',
      '/pomodoro-float',
      '/quick-capture',
      '/notification-toast',
      '/today-todo',
      '/today-todo/',
      '/rapi-float/panel?x=1',
    ];
    expect(sentFor(...popups)).toEqual([]);
  });

  it('does not skip look-alike paths', () => {
    expect(sentFor('/today-todo-archive')).toEqual(['/today-todo-archive']);
  });

  it('posts only the path', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    sendPageView('/kanban');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/behavior\/page-view$/);
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ path: '/kanban' }));
    expect(new Headers(init.headers).get('x-rapitas-source')).toBe('ui');
  });

  it('swallows a failed send', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('timeout');
    });
    const onError = vi.spyOn(console, 'error');
    vi.stubGlobal('fetch', fetchMock);
    expect(() => sendPageView('/kanban')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
});
