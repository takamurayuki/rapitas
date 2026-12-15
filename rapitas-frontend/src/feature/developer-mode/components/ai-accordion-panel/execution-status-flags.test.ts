/**
 * execution-status-flags tests
 *
 * The agent process ending (SSE) must not complete a run the poller still holds.
 */
import { deriveExecutionStatusFlags } from './execution-status-flags';

const flags = (pollingStatus: string, sseStatus: string) =>
  deriveExecutionStatusFlags({
    pollingStatus,
    sseStatus,
    pollingWaitingForInput: false,
    pollingError: null,
    sseError: null,
    executionError: null,
    executionResult: null,
    isExecuting: false,
    isPollingRunning: true,
    isSseRunning: false,
    isParallelExecutionRunning: false,
    isRestoredTerminal: false,
    logsLength: 1,
  });

describe('deriveExecutionStatusFlags', () => {
  it('sse completion does not override a checking verifier', () => {
    expect(flags('running', 'completed')).toMatchObject({ isCompleted: false, isRunning: true });
    expect(flags('failed', 'completed')).toMatchObject({ isCompleted: false, isFailed: true });
  });

  it('sse completion stands when polling has nothing to say or agrees', () => {
    expect(flags('idle', 'completed').isCompleted).toBe(true);
    expect(flags('completed', 'completed').isCompleted).toBe(true);
  });
});
