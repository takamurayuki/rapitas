/**
 * ci-only-checks
 *
 * The checks only CI ran before (tasks 1686, 1836, 1851), scoped to the change:
 * gitleaks secret scanning, the SQLite compatible suite, the test registration
 * check and markdownlint; plus the color-literal search of a generated project
 * with visual rules (task 2064). Not responsible for the overall verdict.
 */
import type { VerificationCheck } from '../verification-check-types';
import { colorLiteralGate } from './color-literal-check';
import { gitleaksCheck } from './gitleaks-check';
import { hasMarkdownlintGate, markdownlintCheck } from './markdownlint-check';
import { sqliteCompatCheck } from './sqlite-compat-check';
import { hasUnlistedTestsGate, unlistedTestsCheck } from './unlisted-tests-check';
import { timeCheck } from '../check-timing';

export { gitleaksCheck, gitleaksRunner, GITLEAKS_VERSION } from './gitleaks-check';
export { sqliteCompatCheck, sqliteCompatEnv } from './sqlite-compat-check';
export { hasUnlistedTestsGate, unlistedTestsCheck } from './unlisted-tests-check';
export { hasMarkdownlintGate, markdownlintCheck, markdownlintRunner } from './markdownlint-check';

/**
 * Run every CI-only check that applies to this repository.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @param preferredBaseBranch - Branch the worktree was cut from / 分岐元ブランチ
 * @returns The applicable checks / 対象となる検査の結果
 */
export async function runCiOnlyChecks(
  workdir: string,
  allChanged: string[],
  preferredBaseBranch?: string | null,
): Promise<VerificationCheck[]> {
  const results = [
    await timeCheck('gitleaks', () => gitleaksCheck(workdir, preferredBaseBranch)),
    await timeCheck('sqlite-compat', () => sqliteCompatCheck(workdir, allChanged)),
    // Gated outside timeCheck: a repository without the CI check records no timing.
    hasUnlistedTestsGate(workdir)
      ? await timeCheck('unlisted-tests', async () => unlistedTestsCheck(workdir, allChanged))
      : null,
    hasMarkdownlintGate(workdir)
      ? await timeCheck('markdownlint', () => markdownlintCheck(workdir, allChanged))
      : null,
    await colorLiteralGate(workdir, preferredBaseBranch),
  ];
  return results.filter((check): check is VerificationCheck => check !== null);
}
