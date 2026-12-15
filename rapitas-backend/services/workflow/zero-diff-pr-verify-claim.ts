/** 差分0件の競合解消に限り、正常なテスト未実行の申告を検証する。 */
import type { ValidationResult } from './phase-output-validator';
import { validateVerifyByProse } from './phase-output-validator-legacy-prose';
import { checkVerifyClaim, parseVerifyClaim, type MeasuredVerification } from './verify-claim';
import {
  confirmZeroDiffPr,
  inspectZeroDiffTarget,
  type ZeroDiffClaimBinding,
} from './zero-diff-pr-completion';

export type ZeroDiffVerifyValidation = ValidationResult & { zeroDiffClaim?: ZeroDiffClaimBinding };

export async function allowZeroDiffTestsNotRun(
  taskId: number,
  content: string,
  plan: string | undefined,
  measured: MeasuredVerification | undefined,
  validation: ValidationResult,
): Promise<ZeroDiffVerifyValidation> {
  if (validation.ok) return validation;
  const verdict = checkVerifyClaim(content, measured);
  if (verdict.kind !== 'rejected' || verdict.code !== 'tests-not-run') return validation;

  const parsed = parseVerifyClaim(content);
  if (parsed.kind !== 'ok') return validation;
  const { claim } = parsed;
  const checks = measured?.job?.checks?.filter((check) => check.name === 'test');
  const test = checks?.[0];
  if (
    claim.overall !== 'success' ||
    measured?.job?.runId !== claim.runId ||
    claim.tests.ran ||
    claim.tests.failed !== 0 ||
    (claim.tests.passed !== null && claim.tests.passed !== 0) ||
    checks?.length !== 1 ||
    test?.ran !== false ||
    test.ok !== true ||
    test.errorCount !== 0 ||
    (test.passedCount !== undefined && test.passedCount !== 0) ||
    test.unverifiable ||
    test.indeterminate
  )
    return validation;

  // parseVerifyClaim が単一と確認したフェンスを、再検証に使う本文からだけ除く。
  const fence = /^```json:verify-claim[ \t]*\r?\n[\s\S]*?^```/m.exec(content);
  if (!fence) return validation;
  const tail = content.slice(fence.index + fence[0].length);
  if (!/^[ \t]*(?:\r?\n|$)/.test(tail)) return validation;
  // NOTE: this path runs no test, so the wording verdict still has to pass here. The
  // log check is repeated because removing the block changes the noise ratio.
  const prose = content.slice(0, fence.index) + tail;
  // Imported here: suites that replace the validator export only what their path calls.
  const { looksLogPolluted } = await import('./phase-output-validator');
  if (looksLogPolluted(prose)) return validation;
  const checked = validateVerifyByProse(prose, plan);
  if (!checked.ok) return validation;

  const target = await inspectZeroDiffTarget(taskId);
  if (target.kind !== 'candidate' || target.head !== claim.sha) return validation;
  const proof = await confirmZeroDiffPr(taskId, target);
  if (proof.kind !== 'confirmed') return validation;

  return {
    ...checked,
    zeroDiffClaim: {
      runId: claim.runId,
      sha: claim.sha,
      prNumber: target.prNumber,
      path: target.path,
      title: target.title,
      branch: target.branch,
      repository: proof.repository,
    },
  };
}
