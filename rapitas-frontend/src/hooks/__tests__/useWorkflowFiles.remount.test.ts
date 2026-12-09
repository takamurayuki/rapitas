/**
 * useWorkflowFiles.remount.test
 *
 * The load effect running twice for the same task while the first request is in
 * flight still ends with the files on screen. React's dev StrictMode does exactly
 * this on every mount; here the second run is forced by a `t` that changes on
 * the first re-renders and is stable afterwards.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { useWorkflowFiles } from '../workflow/useWorkflowFiles';

// A new `t` gives the load callback a new identity, so the load effect is cleaned up
// and run again on the re-render that follows the first request. Stable after that,
// as in the app.
const translations = vi.hoisted(() => ({ renders: 0, stable: (key: string) => key }));
vi.mock('next-intl', () => ({
  useTranslations: () => (++translations.renders <= 2 ? (key: string) => key : translations.stable),
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: { subscribe: () => () => {} },
}));

const response = {
  research: { type: 'research', exists: true, content: '# Research' },
  question: { type: 'question', exists: false },
  plan: { type: 'plan', exists: true, content: '# Plan' },
  verify: { type: 'verify', exists: false },
  workflowStatus: 'plan_approved',
};

afterEach(() => vi.unstubAllGlobals());

describe('useWorkflowFiles when the load effect runs twice', () => {
  // Task 1871 on 2026-12-10: the research and plan tabs stayed empty on the dev
  // server. The second run found the first request in flight and returned, and
  // the first reply was then dropped as belonging to an older run.
  it('reads again after the stale reply instead of staying empty', async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ ok: true, json: () => Promise.resolve(response) }), 20),
          ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useWorkflowFiles(1));
    await waitFor(() => expect(result.current.files?.research.exists).toBe(true));
    expect(result.current.files?.plan.exists).toBe(true);
    expect(result.current.workflowStatus).toBe('plan_approved');
  });
});
