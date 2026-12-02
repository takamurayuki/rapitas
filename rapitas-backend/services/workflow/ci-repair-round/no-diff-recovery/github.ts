/**
 * ci-repair-round / no-diff-recovery / github
 *
 * The gh calls only the no-diff recovery needs: how far a PR head is behind its
 * base, one workflow run's state, and re-running its failed jobs. Not
 * responsible for the PR checks or branch update (auto-merge-checks).
 *
 * NOTE: Kept out of auto-merge-checks on purpose — many tests mock that module
 * with a fixed export list and would fail to load on a new export.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../../../config/logger';
import { ghPath } from '../../auto-merge-checks';

const log = createLogger('workflow:ci-no-diff-github');

/** Branch names, SHAs and run ids that are safe to put on a command line. */
const SAFE_REF = /^[\w][\w./-]*$/;

async function gh(cwd: string, args: string): Promise<string> {
  // promisify is applied per call so a test's replacement of exec is picked up.
  const { stdout } = await promisify(exec)(`${ghPath()} ${args}`, { cwd, encoding: 'utf8' });
  return String(stdout);
}

/**
 * Number of base commits the head does not contain.
 *
 * @param cwd - Repo working directory / 作業ディレクトリ
 * @param base - Base branch name / ベースブランチ
 * @param headSha - PR head SHA / PR の head
 * @returns The count, or null when it cannot be read / 読めなければ null
 */
export async function readBehindBy(
  cwd: string,
  base: string,
  headSha: string,
): Promise<number | null> {
  if (!SAFE_REF.test(base) || !SAFE_REF.test(headSha)) return null;
  try {
    const out = (
      await gh(cwd, `api "repos/{owner}/{repo}/compare/${base}...${headSha}" --jq .behind_by`)
    ).trim();
    return /^\d+$/.test(out) ? Number(out) : null;
  } catch (err) {
    log.warn({ err, base, headSha }, '[ci-no-diff] could not compare the head with the base');
    return null;
  }
}

/**
 * Head SHA and status of one workflow run.
 *
 * @param cwd - Repo working directory / 作業ディレクトリ
 * @param runId - Actions run id / run の id
 * @returns Run state, or null when it cannot be read / 読めなければ null
 */
export async function readRunState(
  cwd: string,
  runId: string,
): Promise<{ headSha: string; status: string } | null> {
  if (!SAFE_REF.test(runId)) return null;
  try {
    const parsed = JSON.parse(await gh(cwd, `run view ${runId} --json headSha,status`)) as {
      headSha?: unknown;
      status?: unknown;
    };
    return typeof parsed.headSha === 'string' && typeof parsed.status === 'string'
      ? { headSha: parsed.headSha, status: parsed.status }
      : null;
  } catch (err) {
    log.warn({ err, runId }, '[ci-no-diff] could not read the run state');
    return null;
  }
}

/**
 * Re-run only the failed jobs of a run. Never throws.
 *
 * @param cwd - Repo working directory / 作業ディレクトリ
 * @param runId - Actions run id / run の id
 * @returns True when gh accepted it / gh が受け付けたら true
 */
export async function rerunFailedJobs(cwd: string, runId: string): Promise<boolean> {
  if (!SAFE_REF.test(runId)) return false;
  try {
    await gh(cwd, `run rerun ${runId} --failed`);
    return true;
  } catch (err) {
    log.warn({ err, runId }, '[ci-no-diff] gh refused the re-run');
    return false;
  }
}
