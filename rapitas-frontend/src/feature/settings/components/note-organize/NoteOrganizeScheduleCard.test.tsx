/**
 * NoteOrganizeScheduleCard.test
 *
 * The scheduled-organize switch (nav78 design §3.4, Q2 = (b)): reads the
 * setting (absent = off), PATCHes `noteOrganizeScheduledEnabled`, and says
 * where the result shows. The switch moves only when the PATCH answer
 * carries the requested value as a boolean; a failed save — an HTTP error, or
 * a 2xx answer that lacks the value or carries another — leaves the switch as
 * it was and shows the failure. The switch is disabled until the first read
 * settles.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ja from '../../../../../messages/ja.json';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));

import { NoteOrganizeScheduleCard } from './NoteOrganizeScheduleCard';

function serve(settings: Record<string, unknown>) {
  global.fetch = vi.fn(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(settings) }),
  ) as unknown as typeof fetch;
}

/** GET answers `settings`; PATCH answers `patched` (the server's saved row). */
function serveBoth(settings: Record<string, unknown>, patched: unknown) {
  global.fetch = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(init?.method === 'PATCH' ? patched : settings),
    }),
  ) as unknown as typeof fetch;
}

beforeEach(() => serve({}));

describe('NoteOrganizeScheduleCard', () => {
  it('reads a server without the field as off', async () => {
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('shows on when the server says so, and PATCHes the new value', async () => {
    serveBoth(
      { noteOrganizeScheduledEnabled: true },
      { id: 1, noteOrganizeScheduledEnabled: false },
    );
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
    const [url, init] = vi.mocked(global.fetch).mock.calls.at(-1)!;
    expect(url).toBe('http://test/settings');
    expect((init as RequestInit).method).toBe('PATCH');
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      noteOrganizeScheduledEnabled: false,
    });
  });

  it('a failed save leaves the switch and shows the failure', async () => {
    serve({ noteOrganizeScheduledEnabled: false });
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) }),
    ) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('saveError'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it.each([
    ['lacks the value', { id: 1 }],
    ['carries the other value', { id: 1, noteOrganizeScheduledEnabled: false }],
    ['carries a non-boolean', { id: 1, noteOrganizeScheduledEnabled: 'true' }],
    ['is not an object', null],
  ])('a 2xx answer that %s is a failed save', async (_label, patched) => {
    serveBoth({ noteOrganizeScheduledEnabled: false }, patched);
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('saveError'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByRole('checkbox')).not.toBeDisabled();
  });

  it('a 2xx answer whose body cannot be read is a failed save', async () => {
    serve({ noteOrganizeScheduledEnabled: true });
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked());
    global.fetch = vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('x')) }),
    ) as unknown as typeof fetch;
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('saveError'));
    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('switches on once the answer carries the stored true', async () => {
    serveBoth({}, { id: 1, noteOrganizeScheduledEnabled: true });
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed read shows off and says so', async () => {
    global.fetch = vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    render(<NoteOrganizeScheduleCard />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('loadError'));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('cannot be switched until the first read arrives', async () => {
    let answer: (v: unknown) => void = () => {};
    global.fetch = vi.fn(
      () => new Promise((resolve) => (answer = resolve)),
    ) as unknown as typeof fetch;
    render(<NoteOrganizeScheduleCard />);
    expect(screen.getByRole('checkbox')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    const methods = vi.mocked(global.fetch).mock.calls.map(([, init]) => init?.method ?? 'GET');
    expect(methods).not.toContain('PATCH');
    answer({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ noteOrganizeScheduledEnabled: true }),
    });
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeDisabled());
    expect(screen.getByRole('checkbox')).toBeChecked();
  });

  it('says the default is off and where the result shows', () => {
    const text = (ja as { settings: { noteOrganizeSchedule: Record<string, string> } }).settings
      .noteOrganizeSchedule;
    expect(text.description).toContain('既定はオフ');
    expect(text.resultNote).toContain('前回の自動整理');
  });
});
