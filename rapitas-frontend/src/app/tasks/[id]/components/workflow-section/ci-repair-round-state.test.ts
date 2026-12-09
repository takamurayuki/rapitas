/**
 * ci-repair-round-state — open/closed, failed checks, waits and acceptance of the close route.
 */
import { describe, expect, it } from 'vitest';
import { deriveOpenRound, isCloseAccepted, type RoundTransition } from './ci-repair-round-state';

const row = (
  id: number,
  cause: string,
  createdAt: string,
  metadata?: unknown,
): RoundTransition => ({ id, cause, createdAt, metadata });
const T1 = '2026-12-08T01:00:00.000Z';
const T2 = '2026-12-08T02:00:00.000Z';
const T3 = '2026-12-08T03:00:00.000Z';

describe('deriveOpenRound', () => {
  it('returns closed when there are no transitions', () => {
    expect(deriveOpenRound([])).toBeNull();
    expect(deriveOpenRound(null)).toBeNull();
    expect(deriveOpenRound([row(1, 'verify_repair', T1)])).toBeNull();
  });

  it('treats a round with no merge-wait row as open', () => {
    const r = deriveOpenRound([row(1, 'ci_repair', T1, { failedChecks: ['Lint', 'Test'] })]);
    expect(r?.failedChecks).toEqual(['Lint', 'Test']);
    expect(r?.waits).toEqual([]);
  });

  it('treats equal createdAt as closed', () => {
    expect(
      deriveOpenRound([row(1, 'ci_repair', T1), row(2, 'verify_awaiting_required_merge', T1)]),
    ).toBeNull();
  });

  it('is closed when the merge wait is newer, open when the repair is newer', () => {
    expect(
      deriveOpenRound([row(1, 'ci_repair', T1), row(2, 'verify_awaiting_required_merge', T2)]),
    ).toBeNull();
    expect(
      deriveOpenRound([row(1, 'verify_awaiting_required_merge', T1), row(2, 'ci_repair', T2)]),
    ).not.toBeNull();
  });

  it('prefers higher id on equal createdAt for failedChecks', () => {
    const r = deriveOpenRound([
      row(5, 'ci_repair', T1, { failedChecks: ['New'] }),
      row(3, 'ci_repair', T1, { failedChecks: ['Old'] }),
    ]);
    expect(r?.failedChecks).toEqual(['New']);
  });

  it('uses only the latest round', () => {
    const r = deriveOpenRound([
      row(1, 'ci_repair', T1, { failedChecks: ['First'] }),
      row(2, 'verify_awaiting_required_merge', T2),
      row(3, 'ci_repair', T3, { failedChecks: ['Second'] }),
    ]);
    expect(r?.failedChecks).toEqual(['Second']);
  });

  it('falls back when failedChecks is malformed', () => {
    expect(deriveOpenRound([row(1, 'ci_repair', T1)])?.failedChecks).toEqual([]);
    expect(
      deriveOpenRound([row(1, 'ci_repair', T1, { failedChecks: 'Lint' })])?.failedChecks,
    ).toEqual([]);
    expect(
      deriveOpenRound([row(1, 'ci_repair', T1, { failedChecks: ['A', 3, null, ''] })])
        ?.failedChecks,
    ).toEqual(['A']);
    expect(deriveOpenRound([row(1, 'ci_repair', T1, '{bad json')])?.failedChecks).toEqual([]);
  });

  it('reads metadata given as a JSON string', () => {
    const r = deriveOpenRound([row(1, 'ci_repair', T1, '{"failedChecks":["Lint"]}')]);
    expect(r?.failedChecks).toEqual(['Lint']);
  });

  it('ignores rows with invalid createdAt', () => {
    expect(deriveOpenRound([row(1, 'ci_repair', 'not a date')])).toBeNull();
    const r = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(2, 'verify_awaiting_required_merge', 'garbage'),
    ]);
    expect(r).not.toBeNull();
  });

  it('shows stale and publish-failed waits recorded after the repair only', () => {
    const r = deriveOpenRound([
      row(1, 'ci_repair_stale_pr_merged', T1),
      row(2, 'ci_repair', T2),
      row(3, 'ci_repair_stale_head_changed', T3),
      row(4, 'ci_repair_publish_failed', T3, { outcome: 'merge_conflict' }),
    ]);
    expect(r?.waits).toEqual([
      { kind: 'stale', cause: 'ci_repair_stale_head_changed' },
      { kind: 'publishFailed', outcome: 'merge_conflict' },
    ]);
    expect(
      deriveOpenRound([row(1, 'ci_repair_stale_pr_merged', T1), row(2, 'ci_repair', T2)])?.waits,
    ).toEqual([]);
  });
});

describe('publish outcome', () => {
  it('clears publish-failed wait after a later fix_pushed', () => {
    const r = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(2, 'ci_repair_publish_failed', T2, { outcome: 'merge_conflict' }),
      row(3, 'ci_repair_fix_pushed', T3),
    ]);
    expect(r?.waits).toEqual([]);
  });

  it('shows publish-failed wait when it is the latest outcome', () => {
    const r = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(2, 'ci_repair_fix_pushed', T2),
      row(3, 'ci_repair_publish_failed', T3, { outcome: 'x' }),
    ]);
    expect(r?.waits).toEqual([{ kind: 'publishFailed', outcome: 'x' }]);
  });

  it('prefers higher id on equal createdAt for publish outcome', () => {
    const failedLater = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(2, 'ci_repair_fix_pushed', T2),
      row(3, 'ci_repair_publish_failed', T2),
    ]);
    expect(failedLater?.waits).toEqual([{ kind: 'publishFailed', outcome: null }]);
    const pushedLater = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(5, 'ci_repair_fix_pushed', T2),
      row(3, 'ci_repair_publish_failed', T2),
    ]);
    expect(pushedLater?.waits).toEqual([]);
  });

  it('shows no publish wait for a no_diff outcome', () => {
    const r = deriveOpenRound([
      row(1, 'ci_repair', T1),
      row(2, 'ci_repair_publish_failed', T2),
      row(3, 'ci_repair_no_diff', T3),
    ]);
    expect(r?.waits).toEqual([]);
  });
});

describe('isCloseAccepted', () => {
  it('shows control only for closable statuses', () => {
    for (const s of ['in-progress', 'in_progress', 'blocked']) {
      expect(isCloseAccepted(s, 'verify_done')).toBe(true);
    }
    for (const s of ['done', 'cancelled', 'todo', '', null, undefined]) {
      expect(isCloseAccepted(s, 'verify_done')).toBe(false);
    }
  });

  it('hides control when workflow is completed', () => {
    expect(isCloseAccepted('in_progress', 'completed')).toBe(false);
    expect(isCloseAccepted('in_progress', null)).toBe(true);
  });
});
