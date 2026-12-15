/**
 * pr-snapshot.test
 *
 * The snapshot answers only for the PR and repository asked about, in a known lifecycle state;
 * anything else is null (never memoized, never settled).
 */
import { describe, expect, test } from 'bun:test';
import { snapshotFromJson } from '../pr-snapshot';

const base = {
  number: 5,
  url: 'https://github.com/Acme/Repo/pull/5',
  state: 'OPEN',
  headRefOid: 'a',
  baseRefName: 'develop',
  baseRefOid: 'b',
  isDraft: false,
  mergeStateStatus: 'CLEAN',
  statusCheckRollup: [],
};
const want = { prNumber: 5, repository: 'acme/repo' };

describe('snapshotFromJson', () => {
  test('accepts the asked PR (repository compared case-insensitively) and lower-cases the state', () => {
    expect(snapshotFromJson(base, want)?.state).toBe('open');
    expect(snapshotFromJson(base, want)?.baseRef).toBe('develop');
  });

  test('mergeStateStatus is carried as mergeState (undefined when absent or not a string)', () => {
    expect(snapshotFromJson({ ...base, mergeStateStatus: 'DIRTY' }, want)?.mergeState).toBe(
      'DIRTY',
    );
    expect(snapshotFromJson({ ...base, mergeStateStatus: undefined }, want)?.mergeState).toBe(
      undefined,
    );
    expect(snapshotFromJson({ ...base, mergeStateStatus: 5 }, want)?.mergeState).toBe(undefined);
  });

  test('another PR number or another repository is null', () => {
    expect(snapshotFromJson({ ...base, number: 6 }, want)).toBeNull();
    expect(snapshotFromJson(base, { ...want, repository: 'acme/other' })).toBeNull();
    expect(snapshotFromJson({ ...base, url: undefined }, want)).toBeNull();
  });

  test('an unknown lifecycle word is null', () => {
    expect(snapshotFromJson({ ...base, state: 'DRAFTING' }, want)).toBeNull();
    expect(snapshotFromJson({ ...base, state: 7 }, want)).toBeNull();
  });

  test('a changed CI rollup or head changes the fingerprint; a reordered rollup does not', () => {
    const a = {
      ...base,
      statusCheckRollup: [
        { name: 'x', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { name: 'y', status: 'QUEUED' },
      ],
    };
    const reordered = { ...a, statusCheckRollup: [...a.statusCheckRollup].reverse() };
    expect(snapshotFromJson(a, want)?.fingerprint).toBe(
      snapshotFromJson(reordered, want)?.fingerprint,
    );
    expect(snapshotFromJson({ ...a, headRefOid: 'z' }, want)?.fingerprint).not.toBe(
      snapshotFromJson(a, want)?.fingerprint,
    );
  });
});
