/**
 * workflow-stage-limit.verifier.integration.test
 *
 * The verifier's context stage measures lint, typecheck and tests of the worktree
 * (verifier-ground-truth), which takes minutes. Under the two-minute short-stage
 * limit it was cut off and requeued from scratch every time, so 1707 and 1839
 * never reached their verifier on 2026-12-08. Other roles keep the short limit.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { armedLimits, startInside, transition } from './workflow-stage-limit.test-harness';
import { VERIFIER_CONTEXT_LIMIT_MS, contextStageLimitMs } from './workflow-stage-limit';

afterEach(() => {
  transition.role = 'implementer';
});

describe('the context stage limit follows the role', () => {
  test('a verifier context is not held to the short stage limit', async () => {
    transition.role = 'verifier';
    const { done, release } = await startInside('context');
    expect(armedLimits.size).toBe(0);
    release();
    await done;
  });

  test('an implementer context keeps the short stage limit', async () => {
    const { done, release } = await startInside('context');
    expect(armedLimits.size).toBe(1);
    release();
    await done;
  });

  test('the verifier limit is still finite and longer than the short one', () => {
    expect(contextStageLimitMs('verifier')).toBe(VERIFIER_CONTEXT_LIMIT_MS);
    expect(VERIFIER_CONTEXT_LIMIT_MS).toBeGreaterThanOrEqual(15 * 60_000);
    expect(Number.isFinite(VERIFIER_CONTEXT_LIMIT_MS)).toBe(true);
  });
});
