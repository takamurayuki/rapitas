/**
 * SimpleLogEntry / SimpleLogEntryList — beacon visibility tests
 *
 * The pulsing "progress" beacon exists to explain why nothing is showing
 * right now (e.g. "思考中…"); it must appear ONLY on the last rendered entry,
 * never on an older progress entry buried in history — otherwise stale
 * history reads as still-active work.
 */
import { describe, test, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { SimpleLogEntry, SimpleLogEntryList } from '../simple-log-entry';
import type { UserFriendlyLogEntry } from '../../../utils/log-pattern-rules';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock('@/components/markdown/MarkdownView', () => ({
  MarkdownView: () => null,
}));

// Counts how many mechanical rows actually render (each render looks up its icon once).
const iconLookups = vi.hoisted(() => ({ count: 0 }));
vi.mock('../log-entry-icons', () => ({
  getLogEntryIcon: () => {
    iconLookups.count++;
    return (props: Record<string, unknown>) => <svg {...props} />;
  },
}));

const PROGRESS_ENTRY: UserFriendlyLogEntry = {
  category: 'progress',
  message: '思考中…',
  iconName: 'Loader',
};

const INFO_ENTRY: UserFriendlyLogEntry = {
  category: 'info',
  message: 'ファイルを編集しました',
  iconName: 'FileEdit',
};

function beaconCount(container: HTMLElement): number {
  return container.querySelectorAll('.animate-pulse').length;
}

describe('SimpleLogEntry — beacon gating', () => {
  test('shows the beacon when a progress entry IS the last entry', () => {
    const { container } = render(<SimpleLogEntry entry={PROGRESS_ENTRY} index={0} isLastEntry />);
    expect(beaconCount(container)).toBe(1);
  });

  test('hides the beacon when a progress entry is NOT the last entry', () => {
    const { container } = render(
      <SimpleLogEntry entry={PROGRESS_ENTRY} index={0} isLastEntry={false} />,
    );
    expect(beaconCount(container)).toBe(0);
  });

  test('defaults to no beacon when isLastEntry is omitted', () => {
    const { container } = render(<SimpleLogEntry entry={PROGRESS_ENTRY} index={0} />);
    expect(beaconCount(container)).toBe(0);
  });

  test('never shows a beacon for a non-progress entry, even when last', () => {
    const { container } = render(<SimpleLogEntry entry={INFO_ENTRY} index={0} isLastEntry />);
    expect(beaconCount(container)).toBe(0);
  });
});

describe('SimpleLogEntryList — only the last entry can beacon', () => {
  test('a trailing progress entry beacons; an earlier one does not', () => {
    const { container } = render(
      <SimpleLogEntryList entries={[PROGRESS_ENTRY, INFO_ENTRY, PROGRESS_ENTRY]} />,
    );
    // Only the LAST entry (index 2, also 'progress') should beacon — the
    // first PROGRESS_ENTRY at index 0 is stale history once index 1/2 exist.
    expect(beaconCount(container)).toBe(1);
  });

  test('draws nothing at all when there are no entries', () => {
    // It used to show a spinner reading "実行ログを待機中…" for an empty list.
    // Nothing here knows whether an execution is running, so claiming to be
    // waiting for one is a guess — and on a task that was never executed it
    // was simply false (reported 2026-10-23). An empty list has nothing to
    // say; the caller owns the explanation.
    const { container } = render(<SimpleLogEntryList entries={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  test('no beacon at all when the last entry is not a progress entry', () => {
    const { container } = render(<SimpleLogEntryList entries={[PROGRESS_ENTRY, INFO_ENTRY]} />);
    expect(beaconCount(container)).toBe(0);
  });
});

describe('SimpleLogEntryList — a poll does not redraw unchanged rows', () => {
  // The execution panel rebuilds every entry object on each ~1 s poll; with
  // ~130 rows that redrew every row every second (measured 2026-12-08).
  const rows = (n: number): UserFriendlyLogEntry[] =>
    Array.from({ length: n }, (_, i) => ({ ...INFO_ENTRY, message: `row ${i}` }));

  test('equal but newly built entries render nothing again', () => {
    const { rerender } = render(<SimpleLogEntryList entries={rows(5)} />);
    iconLookups.count = 0;
    rerender(<SimpleLogEntryList entries={rows(5)} />);
    expect(iconLookups.count).toBe(0);
  });

  test('an appended entry renders only the rows whose content or position changed', () => {
    const { rerender, container } = render(<SimpleLogEntryList entries={rows(5)} />);
    iconLookups.count = 0;
    rerender(<SimpleLogEntryList entries={rows(6)} />);
    // The new row, plus the old last row that is no longer last.
    expect(iconLookups.count).toBe(2);
    expect(container.textContent).toContain('row 5');
  });

  test('a changed entry is redrawn', () => {
    const { rerender, container } = render(<SimpleLogEntryList entries={rows(3)} />);
    expect(container.textContent).not.toContain('repeatCount');
    const next = rows(3);
    next[1] = { ...next[1], count: 4 };
    rerender(<SimpleLogEntryList entries={next} />);
    // The ×N badge (its label key under the mocked translator) appears.
    expect(container.textContent).toContain('repeatCount');
  });
});
