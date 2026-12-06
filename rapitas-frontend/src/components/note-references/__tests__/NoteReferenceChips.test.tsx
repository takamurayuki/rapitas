/**
 * NoteReferenceChips.test
 *
 * The chips under a reply (nav78 design §2.5): headed 「回答時に渡したノート」
 * (never 参照した/使った), a chip opens the note on the notes page, and a note
 * the server no longer has for this workspace (404) becomes
 * 「参照できないノート」 without navigating.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ja from '../../../../messages/ja.json';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
const setCurrentNote = vi.fn();
vi.mock('@/stores/note-store', () => ({
  useNoteStore: { getState: () => ({ setCurrentNote }) },
}));

import { NoteReferenceChips } from '../NoteReferenceChips';

const REFS = [
  { noteId: 'n1', title: '議事録', updatedAt: '2026-12-06T00:00:00.000Z' },
  { noteId: 'n2', title: '手順メモ', updatedAt: '2026-12-05T00:00:00.000Z' },
];

function answer(status: number) {
  global.fetch = vi.fn(() =>
    Promise.resolve({ ok: status === 200, status, json: () => Promise.resolve({}) }),
  ) as unknown as typeof fetch;
}

beforeEach(() => {
  push.mockReset();
  setCurrentNote.mockReset();
  answer(200);
});

describe('NoteReferenceChips', () => {
  it('shows nothing without references', () => {
    const { container } = render(<NoteReferenceChips references={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the heading and one chip per note, in order', () => {
    render(<NoteReferenceChips references={REFS} />);
    expect(screen.getByText('heading')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['議事録', '手順メモ']);
  });

  it('says "given", never "used" or "referred to", in Japanese', () => {
    const refs = (ja as { copilot: { noteRefs: Record<string, string> } }).copilot.noteRefs;
    expect(refs.heading).toBe('回答時に渡したノート');
    expect(refs.unavailable).toBe('参照できないノート');
    expect(JSON.stringify(refs)).not.toMatch(/参照したノート|使ったノート/);
  });

  it('opens the note on the notes page', async () => {
    render(<NoteReferenceChips references={REFS} />);
    fireEvent.click(screen.getByText('議事録'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/notes'));
    expect(setCurrentNote).toHaveBeenCalledWith('n1');
    expect(vi.mocked(global.fetch).mock.calls[0][0]).toBe('http://test/notes/n1');
  });

  it('turns a deleted or other-workspace note into 参照できないノート, without navigating', async () => {
    answer(404);
    render(<NoteReferenceChips references={REFS} />);
    fireEvent.click(screen.getByText('議事録'));
    expect(await screen.findByText('unavailable')).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    expect(setCurrentNote).not.toHaveBeenCalled();
    expect(screen.getByText('手順メモ')).toBeInTheDocument();
  });

  it('does not navigate or mark the note when the check itself failed', async () => {
    answer(500);
    render(<NoteReferenceChips references={REFS} />);
    fireEvent.click(screen.getByText('議事録'));
    await waitFor(() => expect(screen.getByText('議事録')).not.toBeDisabled());
    expect(push).not.toHaveBeenCalled();
    expect(screen.queryByText('unavailable')).toBeNull();
  });
});
