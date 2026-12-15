/**
 * Agent Worker Manager Queries
 *
 * Read-only queries and orchestrator-compatible stubs of AgentWorkerManager.
 * Does not own the worker state or the IPC channel — the subclass provides both.
 */
import type { ExecutionState } from './orchestrator/types';
import type { QuestionKey } from './question-detection';
import type { WorkerState } from './agent-worker/lifecycle';
import * as api from './agent-worker/public-api';

export abstract class AgentWorkerManagerQueries {
  protected abstract state: WorkerState;

  protected abstract ipc(
    type: string,
    data: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown>;

  /** Retrieves active executions within a session (async). */
  async getSessionExecutionsAsync(sessionId: number): Promise<ExecutionState[]> {
    return api.getSessionExecutionsAsync(this.ipc.bind(this), sessionId);
  }

  /** Retrieves the active execution count (async). */
  async getActiveExecutionCountAsync(): Promise<number> {
    const count = (await this.ipc('get-active-count', {}, 5000)) as number;
    this.state.cachedActiveCount = count;
    return count;
  }

  /** Retrieves the active execution count synchronously (cached value). */
  getActiveExecutionCount(): number {
    return this.state.cachedActiveCount;
  }

  /** Async retrieval of question timeout info. */
  async getQuestionTimeoutInfoAsync(
    executionId: number,
  ): Promise<{ remainingSeconds: number; deadline: Date; questionKey?: QuestionKey } | null> {
    return api.getQuestionTimeoutInfoAsync(this.ipc.bind(this), executionId);
  }

  /**
   * Asynchronously retrieves the list of active execution IDs from the worker process.
   * Used by the resumable-executions API for accurate active execution detection.
   * Returns an empty array immediately when the worker is not ready or shutting down,
   * matching the early-return pattern in lifecycle.ts:198.
   *
   * @returns Array of active execution IDs / アクティブ実行IDリスト（未準備時は空配列）
   */
  async getActiveExecutionIdsAsync(): Promise<number[]> {
    // Guard matches lifecycle.ts:198 — skip IPC when worker is not ready or shutting down.
    if (!this.state.isWorkerReady || this.state.isShuttingDown) {
      return [];
    }
    return api.getActiveExecutionIdsAsync(this.ipc.bind(this));
  }

  /**
   * Active executions of the worker with their start times, for diagnostics.
   *
   * NOTE: Same IPC message as getActiveExecutionIdsAsync, but failures are thrown
   * rather than turned into an empty list: a diagnostic must tell "could not read"
   * apart from "nothing is running", while the count keeps its existing behaviour.
   *
   * @returns Execution IDs with ISO start times / 実行IDと開始時刻（ISO文字列）
   * @throws {Error} When the worker is not ready, shutting down, or IPC fails / 未準備・停止中・IPC失敗
   */
  async getActiveExecutionInfosAsync(): Promise<Array<{ executionId: number; startedAt: string }>> {
    if (!this.state.isWorkerReady || this.state.isShuttingDown) {
      throw new Error('Worker not ready');
    }
    const infos = (await this.ipc('get-active-agent-infos', {}, 5000)) as Array<{
      executionId: number;
      startedAt: string;
    }>;
    return infos.map(({ executionId, startedAt }) => ({ executionId, startedAt }));
  }

  // ==================== Sync Compatibility Methods ====================

  /**
   * Sync version of getSessionExecutions (for compatibility).
   * Worker communication is async, so this always returns an empty array.
   * Use getSessionExecutionsAsync() when accurate values are needed.
   */
  getSessionExecutions(_sessionId: number): ExecutionState[] {
    return [];
  }

  getActiveAgentInfos(): Array<{
    executionId: number;
    sessionId: number;
    taskId: number;
    startedAt: Date;
    lastOutput: string;
  }> {
    return [];
  }

  getActiveExecutions(): ExecutionState[] {
    return [];
  }

  getExecutionState(_executionId: number): ExecutionState | undefined {
    return undefined;
  }

  // ==================== Stub Methods (Orchestrator-compatible) ====================

  addEventListener(_listener: (event: unknown) => void): void {
    // Events are already bridged to SSE via handleOrchestratorEvent
  }

  removeEventListener(_listener: (event: unknown) => void): void {}

  isInShutdown(): boolean {
    return this.state.isShuttingDown;
  }

  setServerStopCallback(_callback: () => Promise<void> | void): void {
    // Worker does not stop the server
  }

  async stopServer(): Promise<void> {
    // Handled directly in the main process index.ts
  }

  public getIsWorkerReady(): boolean {
    return this.state.isWorkerReady;
  }
}
