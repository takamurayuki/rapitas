/**
 * index.barrel.test
 *
 * Task 1975. The watcher imports markConflictResolved from the auto-merge-steps barrel, so the
 * barrel must re-export the real function (no mocks here, unlike the watcher harness).
 */
import { describe, expect, test } from 'bun:test';
import * as steps from './index';
import { markConflictResolved } from './conflict-resolved';

describe('auto-merge-steps barrel', () => {
  test('re-exports the real markConflictResolved', () => {
    expect(steps.markConflictResolved).toBe(markConflictResolved);
  });
});
