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

interface HarnessProps {
  seed?: number;
  reason?: string;
  submitting?: boolean;
  single?: boolean;
}

function Harness({ seed = 0, reason = '', submitting = false, single }: HarnessProps) {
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
        submitting={submitting}
        onNavigate={() => {}}
        onSelect={() => {}}
        reason={reason}
        onReasonChange={() => {}}
        onReject={() => {}}
        comments={comments}
        single={single ? { prior: [], onBack: () => {} } : undefined}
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

const HINT_ID = 'screen-mock-viewer-reason-hint';
const redo = () => screen.getByTestId('screen-mock-viewer-reject') as HTMLButtonElement;

function expectHint() {
  const hint = screen.getByTestId(HINT_ID);
  expect(redo().disabled).toBe(true);
  expect(hint.id).toBe(HINT_ID);
  expect(hint.textContent).toBe('rejectHint');
  expect(redo().getAttribute('aria-describedby')).toBe(hint.id);
}

function expectNoHint() {
  expect(screen.queryByTestId(HINT_ID)).toBeNull();
  expect(redo().hasAttribute('aria-describedby')).toBe(false);
}

describe('ScreenMockViewer redo hint', () => {
  it('explains why redo is disabled when the reason is empty', () => {
    render(<Harness />);
    expectHint();
  });

  it('shows no hint where there is no redo button', () => {
    const view = render(<Harness />);
    expectHint();
    view.rerender(<Harness single />);
    expect(screen.queryByTestId('screen-mock-viewer-reject')).toBeNull();
    expect(screen.queryByTestId(HINT_ID)).toBeNull();
    view.rerender(<Harness />);
    expectHint();
    fireEvent.click(screen.getByTestId('seed'));
    expect(screen.queryByTestId('screen-mock-viewer-reject')).toBeNull();
    expect(screen.queryByTestId(HINT_ID)).toBeNull();
  });

  it('enables redo and drops the hint at one character', () => {
    const view = render(<Harness />);
    expectHint();
    view.rerender(<Harness reason="a" />);
    expect(redo().disabled).toBe(false);
    expectNoHint();
  });

  it.each(['', 'a'])('shows no hint while submitting (reason "%s")', (reason) => {
    const view = render(<Harness />);
    expectHint();
    view.rerender(<Harness reason={reason} submitting />);
    expect(redo().disabled).toBe(true);
    expectNoHint();
  });

  it('follows the reason as it is typed and cleared', () => {
    const view = render(<Harness />);
    expectHint();
    view.rerender(<Harness reason="a" />);
    expectNoHint();
    view.rerender(<Harness />);
    expectHint();
  });

  it.each([' ', '\u3000', '\n\t'])('treats a whitespace-only reason as empty (%j)', (reason) => {
    render(<Harness reason={reason} />);
    expectHint();
  });

  it('puts the hint just left of the redo button in the same row', () => {
    render(<Harness />);
    expect(redo().previousElementSibling).toBe(screen.getByTestId(HINT_ID));
    const row = redo().parentElement as HTMLElement;
    for (const name of ['flex', 'flex-wrap', 'items-center', 'justify-end', 'gap-x-3', 'gap-y-2']) {
      expect(row.className.split(' ')).toContain(name);
    }
  });
});
