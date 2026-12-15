/**
 * aux-children tests
 *
 * The restart gates must count aux CLI children with the age ceiling, so an
 * orphaned or PID-reused child can no longer hold a restart indefinitely.
 */

import { describe, expect, mock, test } from 'bun:test';

const countMock = mock((_role: string, _ceiling?: { maxAgeMs: number; now?: number }): number => 0);

mock.module('../../agents/agent-process-tracker', () => ({
  countLiveTrackedProcesses: countMock,
}));

const { AUX_CHILD_MAX_AGE_MS, countBlockingAuxChildren } = await import('./aux-children');
const { MAX_CLI_TIMEOUT_MS } = await import('../../../utils/ai-client/claude-cli-timeouts');

describe('countBlockingAuxChildren', () => {
  test('counts cli-agent children with an age ceiling above the longest aux call', () => {
    countMock.mockImplementation(() => 2);
    expect(countBlockingAuxChildren(1_000)).toBe(2);
    expect(countMock).toHaveBeenCalledWith('cli-agent', {
      maxAgeMs: AUX_CHILD_MAX_AGE_MS,
      now: 1_000,
    });
    expect(AUX_CHILD_MAX_AGE_MS).toBeGreaterThan(MAX_CLI_TIMEOUT_MS);
  });
});
