/**
 * verify-repair-duplicate.test
 *
 * Pure behaviour of how a late rejection's reason is folded into the one
 * already stored with the repair in flight.
 */
import { describe, expect, test } from 'bun:test';
import { composeDuplicateReason } from './verify-repair-duplicate';

describe('composeDuplicateReason', () => {
  test('keeps the original reason when the late one is already contained', () => {
    expect(composeDuplicateReason('A and B', 'B')).toEqual({ reason: 'A and B', appended: false });
  });

  test('appends a reason the first one did not say', () => {
    const r = composeDuplicateReason('A', 'C');
    expect(r.appended).toBe(true);
    expect(r.reason).toContain('A');
    expect(r.reason).toContain('C');
  });

  test('an empty late reason adds nothing', () => {
    expect(composeDuplicateReason('A', '  ')).toEqual({ reason: 'A', appended: false });
  });
});
