/**
 * NoteMemoryCard.test
 *
 * The note-access switch (nav78 design §2.7): reads the setting (absent = on),
 * PATCHes `noteMemoryEnabled`, and says that off affects later requests only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ja from '../../../../../messages/ja.json';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { NoteMemoryCard } from './NoteMemoryCard';

function serve(settings: Record<string, unknown>) {
  global.fetch = vi.fn(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(settings) }),
  ) as unknown as typeof fetch;
}

beforeEach(() => serve({}));

describe('NoteMemoryCard', () => {
  it('reads a server without the field as on', async () => {
    render(<NoteMemoryCard />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('shows off when the server says so, and PATCHes the new value', async () => {
    serve({ noteMemoryEnabled: false });
    render(<NoteMemoryCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked());
    const [url, init] = vi.mocked(global.fetch).mock.calls.at(-1)!;
    expect(url).toBe('http://test/settings');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ noteMemoryEnabled: true });
  });

  it('tells the user that off only affects what is sent from now on', () => {
    const text = (ja as { settings: { noteMemory: Record<string, string> } }).settings.noteMemory;
    expect(text.offNote).toContain('これから送る発言');
    expect(text.offNote).toContain('会話を削除');
  });
});
