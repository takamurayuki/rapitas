/**
 * auto-merge-transient-setup
 *
 * Judges whether a failed Actions job is a transient GitHub-side failure: only
 * preparation steps (which run none of the repository's code) failed, with an
 * HTTP 5xx or a connection error. NOT responsible for dispatching the re-run or
 * recording it (auto-merge-env-rerun / auto-merge-cancelled-checks own that).
 *
 * Why: on 2026-12-28 `Setup Bun` failed with `Unexpected HTTP response: 502` on
 * PR #2373 and ci_repair spent an implementer run on a diff it could not fix.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../config/logger';
import { ghPath } from './auto-merge-checks';

const execAsync = promisify(exec);
const log = createLogger('workflow:auto-merge-transient-setup');

/** gh stderr meaning "the run has not finished yet" — transient, unlike a refusal. */
export const RUN_UNFINISHED_STDERR =
  /already running|still (running|in progress)|is in progress|not (yet )?completed/i;

// NOTE: exact names only — `Setup test database` runs `prisma db push`, so a
// `Setup ` prefix match would treat a real code failure as transient.
const SETUP_STEP_NAMES = new Set([
  'Set up job',
  'Checkout repository',
  'Setup Bun',
  'Setup Node.js',
  'Setup Rust',
  'Setup Rust cache',
  'Setup pnpm cache',
  'Setup Flutter',
  'Install pnpm',
  'Install Bun',
]);

/** Actions whose unnamed step (`Run <action>@<ref>`) only prepares the runner. */
const SETUP_ACTIONS = new Set([
  'actions/checkout',
  'actions/cache',
  'actions/setup-node',
  'oven-sh/setup-bun',
  'pnpm/action-setup',
  'dtolnay/rust-toolchain',
  'subosito/flutter-action',
  'swatinem/rust-cache',
]);

// A bare `502` is deliberately absent: it matches line numbers and counts.
const NETWORK_FAILURES = [
  /Unexpected HTTP response: 5\d\d\b/i,
  /returned error: 5\d\d\b/i,
  /status code does not indicate success: 5\d\d\b/i,
  /Response code 5\d\d\b/i,
  /\bHTTP 5\d\d\b/i,
  /\b5\d\d (Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)\b/i,
  /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN)\b/,
  /Could not resolve host|socket hang up|Failed to connect to/i,
  /Connection (reset|refused|timed out)/i,
];

const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out']);

/**
 * Whether a step only prepares the runner.
 *
 * @param name - Step name as gh reports it. / 手順名
 * @returns true for a listed step, ignoring a trailing `(...)`. / 準備の手順か
 */
export function isSetupStep(name: string): boolean {
  const bare = name.replace(/ \([^()]*\)$/, '');
  if (SETUP_STEP_NAMES.has(bare)) return true;
  const action = bare.match(/^Run ([^@\s]+)@\S+$/)?.[1];
  return action !== undefined && SETUP_ACTIONS.has(action.toLowerCase());
}

/**
 * Whether a job log reports an HTTP 5xx or a failed connection.
 *
 * @param text - Failed-step log. / 失敗ログ
 * @returns true when any network-failure wording appears. / 通信の失敗があるか
 */
export function hasTransientNetworkFailure(text: string): boolean {
  return NETWORK_FAILURES.some((re) => re.test(text));
}

interface RunJob {
  databaseId?: number;
  steps?: { name?: unknown; conclusion?: unknown }[];
}

/** Jobs, attempt number and status of a workflow run's latest attempt. */
export interface RunState {
  jobs: RunJob[];
  /** null when gh did not report it. */
  attempt: number | null;
  /** True only when gh reports a status other than `completed`. */
  unfinished: boolean;
}

/**
 * Read a run's jobs, attempt and status.
 *
 * @param cwd - Repo directory for gh. / gh 実行ディレクトリ
 * @param runId - Actions run id. / run id
 * @returns The state, or null on any gh error or when no jobs array is given. / 読めなければ null
 */
export async function readRunState(cwd: string, runId: string): Promise<RunState | null> {
  try {
    const { stdout } = await execAsync(`${ghPath()} run view ${runId} --json jobs,attempt,status`, {
      cwd,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout) as { jobs?: unknown; attempt?: unknown; status?: unknown };
    if (!Array.isArray(parsed.jobs)) return null;
    return {
      jobs: parsed.jobs as RunJob[],
      attempt: typeof parsed.attempt === 'number' ? parsed.attempt : null,
      unfinished: typeof parsed.status === 'string' && parsed.status !== 'completed',
    };
  } catch (err) {
    log.warn({ err, runId }, '[auto-merge] Failed to read the state of a failed run');
    return null;
  }
}

/** `transient`: re-run now. `wait`: decide on a later tick. `no`: not transient. */
export type TransientVerdict = 'transient' | 'wait' | 'no';

/**
 * Judge one failed job. The run's attempt bounds the re-run to once per run,
 * counting a re-run made by hand as that one.
 *
 * @param args.cwd - Repo directory for gh. / gh 実行ディレクトリ
 * @param args.runId - Actions run id. / run id
 * @param args.jobId - Failed job id. / job id
 * @param args.log - Its failed-step log, or null when unreadable. / 失敗ログ
 * @returns The verdict; anything unprovable is `no`. / 判定
 */
export async function judgeTransientSetup(args: {
  cwd: string;
  runId: string;
  jobId: string;
  log: string | null;
}): Promise<TransientVerdict> {
  const { cwd, runId, jobId, log: text } = args;
  if (text !== null && !hasTransientNetworkFailure(text)) return 'no';
  const state = await readRunState(cwd, runId);
  if (!state) return 'no';
  const job = state.jobs.find((j) => String(j.databaseId) === jobId);
  // Right after a re-run the checks still link the previous attempt's job.
  if (!job) return text !== null && state.unfinished ? 'wait' : 'no';
  const failed = (Array.isArray(job.steps) ? job.steps : []).filter((s) =>
    FAILED_CONCLUSIONS.has(String(s.conclusion)),
  );
  if (failed.length === 0 || !failed.every((s) => isSetupStep(String(s.name)))) return 'no';
  if (text === null) return state.unfinished && state.attempt === 1 ? 'wait' : 'no';
  if (state.attempt !== 1) return 'no';
  // gh refuses to re-run a job while its run is still going.
  return state.unfinished ? 'wait' : 'transient';
}
