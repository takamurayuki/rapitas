/**
 * jury-measurement-inputs
 *
 * The measured verification and verify.md's claim that go into the jury prompt.
 * Not responsible for building the prompt or for recording measurements.
 */
import { readWorkflowFile } from '../../workflow/workflow-file-utils';

/**
 * The measured verification and verify.md's claim for the jury prompt.
 * Only a measurement taken on THIS worktree and THIS diff is shown; an older
 * one is history, never counter-evidence against the current claim.
 * Never throws: a missing measurement just means the jury is told so.
 *
 * @param taskId - Task under review / 対象タスク
 * @param target - Worktree and diff fingerprint being reviewed / 審査対象の worktree と差分
 * @returns Rendered measurement and claim (null when absent), and whether a non-matching one was skipped / 実測と自己申告
 */
export async function loadJuryMeasurementInputs(
  taskId: number,
  target: { worktreePath: string; diffFingerprint: string | null },
): Promise<{ measuredVerification: string | null; verifyClaim: string | null; stale: boolean }> {
  try {
    const { loadMeasurementForTarget, renderMeasurementForJury, extractVerifyClaim } =
      await import('./verification-measurement-record');
    const [m, verify] = await Promise.all([
      loadMeasurementForTarget(taskId, target),
      readWorkflowFile(taskId, 'verify').catch(() => null),
    ]);
    return {
      measuredVerification: m.current ? renderMeasurementForJury(m.current) : null,
      verifyClaim: extractVerifyClaim(verify),
      stale: m.stale,
    };
  } catch {
    return { measuredVerification: null, verifyClaim: null, stale: false };
  }
}
