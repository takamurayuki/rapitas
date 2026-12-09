/**
 * verification-timeout-verdict
 *
 * Decides whether a verification run failed only because time limits cut it off
 * (task 1860). Reads the structured command records, never the check's text. Not
 * responsible for recording them or for deciding whether to reuse the run.
 */
import type { CommandEvidence } from '../agents/verification/command-evidence';
import type { VerificationCheck } from '../agents/verification/automated-verifier';

/** Mirrors computeOverallOk: these never decide the verdict. */
const ADVISORY_NAMES = new Set<string>(['scope', 'acceptance']);
/** A narrowed typecheck that is thrown away is followed by the full run that decides. */
const DISCARDABLE_COMMAND = '.rapitas-verify-scoped-';

/**
 * True only when at least one deciding check failed and, for every such check, a
 * command of it was cut off, every other command of it exited 0, and it counts no
 * more errors than there were cut-offs. Anything unknown answers false.
 *
 * @param checks - Checks of the run. / 検査の結果
 * @param commands - Command records of the run. / コマンドの記録
 * @returns Whether the failure is time limits alone. / 時間切れだけの失敗か
 */
export function isTimeoutOnlyFailure(
  checks: readonly Pick<VerificationCheck, 'name' | 'ok' | 'advisory' | 'errorCount'>[] | undefined,
  commands: readonly CommandEvidence[] | undefined,
): boolean {
  if (!checks || !commands) return false;
  const failed = checks.filter(
    (check) => check.ok === false && !check.advisory && !ADVISORY_NAMES.has(check.name),
  );
  if (failed.length === 0) return false;
  return failed.every((check) => {
    const own = commands.filter(
      (c) => c.check === check.name && !c.command.includes(DISCARDABLE_COMMAND),
    );
    const cutOff = own.filter((c) => c.timedOut).length;
    return (
      cutOff > 0 &&
      check.errorCount <= cutOff &&
      own.every((c) => c.timedOut || (c.status === 'exited' && c.exitCode === 0))
    );
  });
}
