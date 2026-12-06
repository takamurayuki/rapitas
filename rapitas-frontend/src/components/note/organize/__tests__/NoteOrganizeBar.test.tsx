/**
 * NoteOrganizeBar.test
 *
 * 「フォルダに整理」 on the notes page (nav78 §3.7), rendered with DUMMY data
 * through a fake organizer API and the real Japanese messages: the latest run
 * shown on open, a run's result 「N件を移動し、フォルダをM件作りました」 with
 * the moved notes and their folders, 「残りは次回の整理で扱います」 only when
 * something was skipped, failed or carried over, the 409 refusal, and the
 * note list reloaded after a run that moved notes. Also: a run aborted after
 * consecutive failures (status `failed`) shown as a failure with what it
 * wrote — blaming write failures only when errorSummary says so — every move of a 100-move run listed, and the previous result closed
 * when a new run starts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ja from '../../../../../messages/ja.json';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test' }));
const strings = (ja as { notes: { organize: Record<string, string> } }).notes.organize;
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    (strings[key] ?? key).replace(/\{(\w+)\}/g, (_m, name: string) => String(values?.[name])),
}));
const loadNotes = vi.fn(async () => {});
vi.mock('@/stores/note-store', () => ({ useNoteStore: { getState: () => ({ loadNotes }) } }));

import NoteOrganizeBar from '../NoteOrganizeBar';
import { useNoteOrganize } from '../useNoteOrganize';
import {
  NoteOrganizeError,
  type NoteOrganizeApi,
  type OrganizeResult,
  type OrganizeRun,
} from '../note-organize-api';

// DUMMY data — not from a real workspace.
const LAST_RUN: OrganizeRun = {
  id: 7,
  trigger: 'manual',
  status: 'succeeded',
  movedCount: 4,
  createdFolders: 1,
  skippedCount: 0,
  failedCount: 0,
  deferredCount: 0,
  deferredReasons: {},
  errorSummary: null,
  startedAt: '2026-12-05T09:30:00.000Z',
  finishedAt: '2026-12-05T09:30:02.000Z',
};
const RESULT: OrganizeResult = {
  runId: 8,
  status: 'succeeded',
  moved: [
    { noteId: 'd1', title: '京都旅行の持ち物', folderName: '旅行' },
    { noteId: 'd2', title: '奈良の宿メモ', folderName: '旅行' },
    { noteId: 'd3', title: '', folderName: '家計' },
  ],
  createdFolders: [{ id: 3, name: '旅行' }],
  skippedCount: 0,
  failedCount: 0,
  deferredCount: 0,
  deferredReasons: {},
  errorSummary: null,
};

function fakeApi(over: Partial<NoteOrganizeApi> = {}): NoteOrganizeApi {
  return { run: async () => RESULT, latest: async () => LAST_RUN, ...over };
}

function Harness({ api }: { api: NoteOrganizeApi }) {
  return <NoteOrganizeBar organize={useNoteOrganize(api)} />;
}

beforeEach(() => {
  loadNotes.mockClear();
});

describe('NoteOrganizeBar (dummy data)', () => {
  it('shows the latest run when the page opens', async () => {
    render(<Harness api={fakeApi()} />);
    const line = await screen.findByTestId('note-organize-last');
    await waitFor(() => expect(line.textContent).toContain('4件を移動し、フォルダを1件作りました'));
    expect(line.textContent).toContain('前回の自動整理');
    expect(line.textContent).not.toContain('残りは次回');
  });

  // nav78 §4.3-4: a scheduled run is shown the same way as the last organize.
  it('shows a scheduled run as the latest run, leftovers included', async () => {
    const scheduled: OrganizeRun = {
      ...LAST_RUN,
      id: 9,
      trigger: 'scheduled',
      status: 'partial',
      movedCount: 2,
      createdFolders: 0,
      deferredCount: 1,
      deferredReasons: { move_cap: 1 },
    };
    render(<Harness api={fakeApi({ latest: async () => scheduled })} />);
    const line = await screen.findByTestId('note-organize-last');
    await waitFor(() => expect(line.textContent).toContain('2件を移動し、フォルダを0件作りました'));
    expect(line.textContent).toContain('前回の自動整理');
    expect(line.textContent).toContain('残りは次回');
  });

  it('runs on the button and shows the counts, the moves and their folders', async () => {
    render(<Harness api={fakeApi()} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      '3件を移動し、フォルダを1件作りました',
    );
    const list = screen.getByRole('list', { name: '移動したノート' });
    expect(list).toHaveTextContent('京都旅行の持ち物 → 旅行');
    expect(list).toHaveTextContent('奈良の宿メモ → 旅行');
    expect(list).toHaveTextContent('(無題) → 家計');
    expect(screen.queryByText('残りは次回の整理で扱います。')).toBeNull();
    expect(loadNotes).toHaveBeenCalledTimes(1);
  });

  it('says the rest is for next time when a run left notes over', async () => {
    const partial = {
      ...RESULT,
      status: 'partial' as const,
      deferredCount: 5,
      deferredReasons: { move_cap: 5 },
    };
    render(<Harness api={fakeApi({ run: async () => partial })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    expect(await screen.findByText('残りは次回の整理で扱います。')).toBeInTheDocument();
  });

  it('shows 0件 and does not reload the list when nothing moved', async () => {
    const none = { ...RESULT, moved: [], createdFolders: [] };
    render(<Harness api={fakeApi({ run: async () => none })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      '0件を移動し、フォルダを0件作りました',
    );
    expect(loadNotes).not.toHaveBeenCalled();
  });

  it('tells the user a run is already in progress on 409', async () => {
    const busy = async (): Promise<OrganizeResult> => {
      throw new NoteOrganizeError(409, 'organize_running');
    };
    render(<Harness api={fakeApi({ run: busy })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('自動整理を実行中です');
  });

  it('shows a failed latest run as not completed', async () => {
    render(<Harness api={fakeApi({ latest: async () => ({ ...LAST_RUN, status: 'failed' }) })} />);
    const line = await screen.findByTestId('note-organize-last');
    await waitFor(() => expect(line.textContent).toContain('完了できませんでした'));
  });

  it('shows an aborted run as a failure with what it wrote and the rest for next time', async () => {
    const aborted: OrganizeResult = {
      ...RESULT,
      status: 'failed',
      failedCount: 10,
      deferredCount: 20,
      deferredReasons: { aborted: 20 },
      errorSummary: 'aborted_after_consecutive_failures; move_failed:Error=10',
    };
    render(<Harness api={fakeApi({ run: async () => aborted })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('書き込みの失敗が続いたため、整理を途中で打ち切りました。');
    expect(alert).toHaveTextContent('打ち切りまでに3件を移動し、フォルダを1件作りました');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('list', { name: '移動したノート' })).toHaveTextContent(
      '京都旅行の持ち物 → 旅行',
    );
    expect(screen.getByText('残りは次回の整理で扱います。')).toBeInTheDocument();
  });

  it('does not blame write failures for a run stopped by anything else (fix2 C1)', async () => {
    const stopped: OrganizeResult = {
      ...RESULT,
      status: 'failed',
      deferredCount: 2,
      deferredReasons: { aborted: 2 },
      errorSummary: 'run_failed:Error=1',
    };
    render(<Harness api={fakeApi({ run: async () => stopped })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('整理を途中で打ち切りました。');
    expect(alert).not.toHaveTextContent('書き込みの失敗');
    expect(alert).toHaveTextContent('打ち切りまでに3件を移動し、フォルダを1件作りました');
  });

  it('shows the counts written before an aborted latest run', async () => {
    const latest = async () => ({ ...LAST_RUN, status: 'failed' as const, deferredCount: 20 });
    render(<Harness api={fakeApi({ latest })} />);
    const line = await screen.findByTestId('note-organize-last');
    await waitFor(() => expect(line.textContent).toContain('完了できませんでした'));
    expect(line.textContent).toContain('4件を移動し、フォルダを1件作りました');
    expect(line.textContent).toContain('残りは次回の整理で扱います');
  });

  it('lists every move of a full run (the 100-move cap), not only the first 50', async () => {
    const moved = Array.from({ length: 100 }, (_, i) => ({
      noteId: `m${i}`,
      title: `メモ${i + 1}`,
      folderName: i < 60 ? '旅行' : '家計',
    }));
    render(<Harness api={fakeApi({ run: async () => ({ ...RESULT, moved }) })} />);
    fireEvent.click(screen.getByRole('button', { name: /フォルダに整理/ }));
    const list = await screen.findByRole('list', { name: '移動したノート' });
    expect(list.querySelectorAll('li')).toHaveLength(100);
    expect(list).toHaveTextContent('メモ51 → 旅行');
    expect(list).toHaveTextContent('メモ100 → 家計');
  });

  it('closes the previous result when a new run starts, so a refusal is not shown beside it', async () => {
    let call = 0;
    const run = async (): Promise<OrganizeResult> => {
      call += 1;
      if (call === 1) return RESULT;
      throw new NoteOrganizeError(409, 'organize_running');
    };
    render(<Harness api={fakeApi({ run })} />);
    const button = screen.getByRole('button', { name: /フォルダに整理/ });
    fireEvent.click(button);
    expect(await screen.findByRole('status')).toBeInTheDocument();
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('自動整理を実行中です');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('list', { name: '移動したノート' })).toBeNull();
    // With the card closed, the latest-run line is back.
    const line = screen.getByTestId('note-organize-last');
    await waitFor(() => expect(line.textContent).toContain('前回の自動整理'));
  });
});
