/**
 * agent-worker-manager-queries.test
 *
 * The timed read of the worker's active executions. It must keep the start time
 * and must fail loudly: an empty list would read as "the worker holds nothing".
 * Uses a stand-in subclass, so no worker process and no module mock is needed.
 */
import { describe, expect, test } from 'bun:test';
import { AgentWorkerManagerQueries } from './agent-worker-manager-queries';
import type { WorkerState } from './agent-worker/lifecycle';

type IpcCall = { type: string; timeoutMs?: number };

class FakeManager extends AgentWorkerManagerQueries {
  calls: IpcCall[] = [];
  reply: () => Promise<unknown> = async () => [];
  protected state = { isWorkerReady: true, isShuttingDown: false } as WorkerState;

  setState(patch: Partial<WorkerState>): void {
    Object.assign(this.state, patch);
  }

  protected ipc(type: string, _data: Record<string, unknown>, timeoutMs?: number) {
    this.calls.push({ type, timeoutMs });
    return this.reply();
  }
}

describe('getActiveExecutionInfosAsync', () => {
  test('keeps the start time of each execution and drops the rest', async () => {
    const manager = new FakeManager();
    manager.reply = async () => [
      { executionId: 41, taskId: 7, startedAt: '2026-12-04T04:02:00.000Z', lastOutput: 'x' },
    ];
    expect(await manager.getActiveExecutionInfosAsync()).toEqual([
      { executionId: 41, startedAt: '2026-12-04T04:02:00.000Z' },
    ]);
    expect(manager.calls).toEqual([{ type: 'get-active-agent-infos', timeoutMs: 5000 }]);
  });

  test('throws without IPC when the worker is not ready', async () => {
    const manager = new FakeManager();
    manager.setState({ isWorkerReady: false });
    await expect(manager.getActiveExecutionInfosAsync()).rejects.toThrow('Worker not ready');
    expect(manager.calls).toEqual([]);
  });

  test('throws without IPC while the worker is shutting down', async () => {
    const manager = new FakeManager();
    manager.setState({ isShuttingDown: true });
    await expect(manager.getActiveExecutionInfosAsync()).rejects.toThrow('Worker not ready');
    expect(manager.calls).toEqual([]);
  });

  test('propagates an IPC failure instead of returning an empty list', async () => {
    const manager = new FakeManager();
    manager.reply = () => Promise.reject(new Error('IPC timeout'));
    await expect(manager.getActiveExecutionInfosAsync()).rejects.toThrow('IPC timeout');
  });
});
