/**
 * Staged gate
 *
 * Runs the verification gate for the base-sync merge as its own recorded stage,
 * so the time it takes and how often it runs can be counted. Not responsible for
 * the gate's judgement.
 */
import { traceVerifyStage } from './stage-recorder';
import type { StageEnd } from './stage-types';

/**
 * @param gate - Verification gate outcome / 検査ゲートの結果
 * @returns Recorded end, with the reused run when no check ran again / 段の終了
 */
export function gateEnd(gate: {
  ok: boolean;
  result?: { summary?: string } | null;
  reusedFromRunId?: string;
}): StageEnd {
  return {
    result: gate.ok ? 'passed' : 'failed',
    reason: gate.ok ? null : (gate.result?.summary ?? 'verification did not run'),
    reusedFromRunId: gate.reusedFromRunId,
  };
}

/**
 * Gate a merge made by the base sync.
 *
 * @param taskId - Task id / タスクID
 * @param gitCwd - Task worktree / 作業ツリー
 * @param sessionId - Agent session for the gate's records / セッションID
 * @returns True when the gate is open / ゲートが通れば true
 */
export async function runBaseSyncGate(
  taskId: number,
  gitCwd: string,
  sessionId?: number,
): Promise<boolean> {
  const gate = await traceVerifyStage(
    taskId,
    'base_sync_gate',
    async () => {
      // Lazy: the verification module graph stays out of the base-sync unit tests.
      const { runVerificationGate } = await import('../../agents/verification/verification-gate');
      return runVerificationGate(taskId, gitCwd, sessionId);
    },
    gateEnd,
  );
  return gate.ok;
}
