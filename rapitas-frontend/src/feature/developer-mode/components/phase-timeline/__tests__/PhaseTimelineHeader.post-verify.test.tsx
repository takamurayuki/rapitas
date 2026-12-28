/**
 * PhaseTimelineHeader.post-verify.test
 *
 * The run-log header words the state after the diff review from the shared
 * verify-delivery table, and draws the working dot only for running states.
 */
import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { PhaseTimelineHeader } from '../PhaseTimelineHeader';
import type { PostVerifyPayload } from '@/types/verify-delivery';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

const baseProps = {
  effectiveStatus: 'in_progress',
  hasRunningPhase: true,
  searchQuery: '',
  onSearchQueryChange: () => {},
  debouncedQuery: '',
  searchOpts: { caseSensitive: false, wholeWord: false, useRegex: false },
  onToggleOpt: () => {},
  matchTotal: 0,
  activeMatch: 0,
  onPrevMatch: () => {},
  onNextMatch: () => {},
  onJumpToRunning: null,
  filterWarnOnly: false,
  onFilterWarnOnlyChange: () => {},
};

const badge = (postVerify: PostVerifyPayload, effectiveStatus = 'in_progress') => {
  const { container } = render(
    <PhaseTimelineHeader
      {...baseProps}
      effectiveStatus={effectiveStatus}
      postVerify={postVerify}
    />,
  );
  return container.querySelector('.bg-blue-500\\/20');
};

describe('PhaseTimelineHeader post-verify word', () => {
  it('header uses table label from postVerify (real API object)', () => {
    const el = badge({ state: 'ci_waiting', running: true });
    expect(el?.textContent).toBe('postVerify.ci_waiting');
    expect(el?.querySelector('.animate-pulse')).not.toBeNull();
  });

  it('draws no working dot for a state that is not running (manual merge)', () => {
    const el = badge({ state: 'pr_created_manual_merge', running: false });
    expect(el?.textContent).toBe('postVerify.pr_created_manual_merge');
    expect(el?.querySelector('span')).toBeNull();
  });

  it('header words a stopped merge in a neutral tone', () => {
    const { container } = render(
      <PhaseTimelineHeader
        {...baseProps}
        postVerify={{ state: 'auto_merge_stopped', running: false }}
      />,
    );
    const el = container.querySelector('.bg-zinc-500\\/20');
    expect(el?.textContent).toBe('postVerify.auto_merge_stopped');
    expect(el?.className).not.toMatch(/amber|yellow|blue/);
    expect(el?.querySelector('[data-testid="CircleAlert-icon"]')).not.toBeNull();
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('keeps the old in-progress word without a post-verify state', () => {
    expect(badge(null)?.textContent).toBe('statusLabel.inProgress');
  });
});
