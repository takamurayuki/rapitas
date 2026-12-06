/**
 * NoteMemoryCard.test
 *
 * The note-access switch (nav78 design §2.7): reads the setting (absent = on),
 * PATCHes `noteMemoryEnabled`, and says that off affects later requests only.
 * A failed save leaves the switch as it was and shows the failure; the switch
 * is disabled until the first read settles, so a late read cannot undo a save.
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

  it('a failed save (error status) leaves the switch and shows the failure', async () => {
    serve({ noteMemoryEnabled: true });
    render(<NoteMemoryCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }),
    ) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('saveError'));
    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('a failed save (network) leaves the switch and shows the failure', async () => {
    serve({ noteMemoryEnabled: false });
    render(<NoteMemoryCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    global.fetch = vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('saveError'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('cannot be switched until the first read arrives, so a late read cannot undo a save', async () => {
    let answer: (v: unknown) => void = () => {};
    global.fetch = vi.fn(
      () => new Promise((resolve) => (answer = resolve)),
    ) as unknown as typeof fetch;
    render(<NoteMemoryCard />);
    expect(screen.getByRole('checkbox')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    const methods = vi.mocked(global.fetch).mock.calls.map(([, init]) => init?.method ?? 'GET');
    expect(methods).not.toContain('PATCH'); // no save while loading
    answer({ ok: true, status: 200, json: () => Promise.resolve({ noteMemoryEnabled: false }) });
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('tells the user that off only affects what is sent from now on', () => {
    const text = (ja as { settings: { noteMemory: Record<string, string> } }).settings.noteMemory;
    expect(text.offNote).toContain('これから送る発言');
    expect(text.offNote).toContain('会話を削除');
  });
});
