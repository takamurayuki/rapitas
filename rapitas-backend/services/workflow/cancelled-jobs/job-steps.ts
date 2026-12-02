/**
 * cancelled-jobs/job-steps
 *
 * Classifies cancelled checks by whether their GitHub Actions job ran any step.
 * NOT responsible for deciding what to do with the classes
 * (settle-unrerunnable owns that).
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';
import { ghPath } from '../auto-merge-checks';
import type { PrCheck } from '../auto-merge-checks';

const execAsync = promisify(exec);
const log = createLogger('workflow:cancelled-job-steps');

/** Cancelled checks partitioned by what their job actually did. */
export interface CancelledJobClasses {
  /** Ran at least one step, or cannot be proven step-less. */
  ran: PrCheck[];
  /** Cancelled before any step: no runner was assigned. */
  neverRan: PrCheck[];
  /** The run's jobs could not be read this time. */
  unreadable: PrCheck[];
}

interface RunJob {
  databaseId?: number;
  steps?: unknown;
}

/** The jobs of a run's latest attempt, or null when no jobs array could be read. */
async function readRunJobs(cwd: string, runId: string): Promise<RunJob[] | null> {
  try {
    const { stdout } = await execAsync(`${ghPath()} run view ${runId} --json jobs`, {
      cwd,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout) as { jobs?: unknown } | null;
    if (!Array.isArray(parsed?.jobs)) throw new Error('gh returned no jobs array');
    return parsed.jobs as RunJob[];
  } catch (err) {
    log.warn({ err, runId }, '[auto-merge] Failed to read the jobs of a cancelled run');
    return null;
  }
}

/**
 * Split cancelled checks by whether their job started any step.
 *
 * Checks are matched to jobs by the job id in their link, because matrix legs
 * can share one name (`Build (macos-latest)` appears twice).
 *
 * @param cwd - Repo directory for gh. / gh 実行ディレクトリ
 * @param cancelled - Cancelled blocking checks. / キャンセルされた必須の検査
 * @returns The three classes; a check without an Actions job link, with no
 *   matching job or no steps array counts as `ran`. / 手順の有無による分類
 */
export async function classifyCancelledJobs(
  cwd: string,
  cancelled: PrCheck[],
): Promise<CancelledJobClasses> {
  const result: CancelledJobClasses = { ran: [], neverRan: [], unreadable: [] };
  const jobsByRun = new Map<string, RunJob[] | null>();
  for (const check of cancelled) {
    const match = check.link?.match(/\/actions\/runs\/(\d+)\/job\/(\d+)/);
    if (!match) {
      result.ran.push(check);
      continue;
    }
    const [, runId, jobId] = match;
    if (!jobsByRun.has(runId)) jobsByRun.set(runId, await readRunJobs(cwd, runId));
    const jobs = jobsByRun.get(runId);
    if (!jobs) {
      result.unreadable.push(check);
      continue;
    }
    const steps = jobs.find((j) => String(j.databaseId) === jobId)?.steps;
    const stepless = Array.isArray(steps) && steps.length === 0;
    (stepless ? result.neverRan : result.ran).push(check);
  }
  return result;
}
