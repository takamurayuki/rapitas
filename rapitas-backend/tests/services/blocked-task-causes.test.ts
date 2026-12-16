/**
 * blocked-task-causes tests
 *
 * Pins that the constants split out of blocked-task-policy.ts keep their values and are still
 * re-exported from the policy module, so existing importers and mock.module users are unaffected.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as causes from '../../services/workflow/blocked-task-causes';
import * as policy from '../../services/workflow/blocked-task-policy';

const read = (f: string) =>
  readFileSync(new URL(`../../services/workflow/${f}`, import.meta.url), 'utf8');

describe('blocked-task-causes', () => {
  test('causes are identical to re-exports', () => {
    const names = Object.keys(causes);
    expect(names.length).toBeGreaterThanOrEqual(20);
    for (const name of names) {
      expect((policy as Record<string, unknown>)[name]).toBe(
        (causes as Record<string, unknown>)[name],
      );
    }
  });

  test('pins literal values and stays ASCII', () => {
    expect(causes.VERIFY_NON_CONVERGENCE_CAUSE).toBe('verify_repair_non_convergence');
    expect(causes.BLOCKED_RETRY_HANDOFF_CAUSE).toBe('blocked_retry_handoff');
    expect(causes.MAX_BLOCKED_RETRY).toBe(2);
    expect(causes.MAX_PR_RECOVERY_ATTEMPTS).toBe(3);
    for (const v of Object.values(causes)) {
      if (typeof v === 'string') expect(/^[\x20-\x7e]+$/.test(v)).toBe(true);
    }
  });

  test('both files stay within 300 lines and the leaf imports nothing', () => {
    for (const f of ['blocked-task-causes.ts', 'blocked-task-policy.ts']) {
      expect(read(f).trimEnd().split('\n').length).toBeLessThanOrEqual(300);
    }
    expect(/^import /m.test(read('blocked-task-causes.ts'))).toBe(false);
  });
});
