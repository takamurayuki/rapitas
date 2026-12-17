/**
 * ScreenMockViewer.test
 *
 * Pins the layout the person picked (tabs across the top, the "how they differ" line above
 * the mock, buttons on the right) and what is absent by decision: no on/off switch for
 * commenting, no comment list, no whole-mock comment field.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ScreenMockViewer } from './ScreenMockViewer';
import { useScreenMockComments } from './use-screen-mock-comments';
import { FRAME_ANSWER } from './screen-mock-comment-test-helpers';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}|${Object.values(values).join('|')}` : key,
}));

const MOCKS = [1, 2, 3].map((n) => ({ id: `mock-${n}`, summary: `狙い${n}`, html: `<p>${n}</p>` }));

function Harness({ seed = 0 }: { seed?: number }) {
  const comments = useScreenMockComments();
  return (
    <>
      <button
        type="button"
        data-testid="seed"
        aria-label="seed"
        onClick={() => {
          for (let i = 0; i < Math.max(seed, 1); i += 1)
            comments.add('mock-1', `c${i}`, FRAME_ANSWER);
        }}
      />
      <ScreenMockViewer
        mocks={MOCKS}
        currentId="mock-1"
        choice={null}
        submitting={false}
        onNavigate={() => {}}
        onSelect={() => {}}
        reason=""
        onReasonChange={() => {}}
        onReject={() => {}}
        comments={comments}
      />
    </>
  );
}

describe('ScreenMockViewer layout', () => {
  it('puts the tabs in one row above the summary, and the summary above the frame', () => {
    render(<Harness />);
    const nav = screen.getByRole('navigation');
    const summary = screen.getAllByText('狙い1').find((e) => e.tagName === 'P') as HTMLElement;
    const frame = screen.getByTestId('screen-mock-viewer-scroll');
    const before = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(nav.className).toContain('flex');
    expect(nav.className).not.toContain('flex-col');
    expect(before(nav, summary)).toBe(true);
    expect(before(summary, frame)).toBe(true);
    expect(nav.querySelectorAll('button')).toHaveLength(3);
  });

  it('right-aligns previous, next and choose under the mock', () => {
    render(<Harness />);
    const row = screen.getByTestId('screen-mock-viewer-select').closest('div') as HTMLElement;
    expect(row.className).toContain('justify-end');
    expect(row.querySelector('[data-testid="screen-mock-viewer-prev"]')).not.toBeNull();
  });

  it('has no check box, no comment list and no whole-mock comment field', () => {
    render(<Harness />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    // The only text field is the redo-all reason.
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
  });

  it('shows the redo-all field with no comments and hides it with one', () => {
    render(<Harness />);
    expect(screen.getByTestId('screen-mock-viewer-reason')).toBeTruthy();
    fireEvent.click(screen.getByTestId('seed'));
    expect(screen.queryByTestId('screen-mock-viewer-reason')).toBeNull();
    expect(screen.getByTestId('screen-mock-viewer-select').textContent).toBe(
      'selectWithComments|1',
    );
  });
});
