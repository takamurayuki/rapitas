/**
 * ci-red-staleness
 *
 * Re-reads the latest completed CI run right before a red-CI concern becomes a
 * task: closes it when the job is green, rewrites its body when still red. NOT
 * responsible for deciding which runs file a concern — ci-green-keeper.ts does.
 */
import { createLogger } from '../../../config/logger';
import type { CiJob } from '../../self-improvement/ci-green-keeper-jobs';
import type { CiRun, CiRunView } from '../../self-improvement/ci-green-keeper';
import { defaultDeps, type CiRedDeps } from './ci-red-staleness-deps';

export type { CiRedDeps } from './ci-red-staleness-deps';

const log = createLogger('auto-run:ci-red-staleness');

const RUNS_FETCHED = 20;
const SECTION = '\n\n### 昇格直前の読み直し\n';
const MB = 1024 * 1024;

/** The part of a concern this check reads and refreshes. */
export interface CiRedConcern {
  id: number;
  source?: string | null;
  title: string;
  detail: string;
  location?: string | null;
}

interface Target {
  cwd: string;
  branch: string;
  workflow: string;
  jobName: string | null;
}

type Reading =
  | { state: 'green'; runId: number }
  | { state: 'red'; runId: number; url?: string; body: string | null; location?: string }
  | { state: 'unreadable' };

const isRed = (conclusion: string | null | undefined) =>
  conclusion === 'failure' || conclusion === 'timed_out';

async function viewRun(d: CiRedDeps, cwd: string, runId: number): Promise<CiRunView> {
  const stdout = await d.gh(cwd, ['run', 'view', String(runId), '--json', 'jobs,url'], {
    timeout: 30_000,
    maxBuffer: 8 * MB,
  });
  const data = JSON.parse(stdout) as { url?: string; jobs?: CiJob[] };
  return { url: data.url, jobs: data.jobs ?? [] };
}

/** Body of a still-red advisory job, or null when no failure list can be built. */
async function buildJobBody(
  d: CiRedDeps,
  target: Target & { jobName: string },
  runId: number,
  view: CiRunView,
  job: CiJob,
): Promise<{ body: string | null; location?: string }> {
  const { cwd, branch, workflow, jobName } = target;
  const logText = await d
    .gh(cwd, ['run', 'view', String(runId), '--log-failed'], {
      timeout: 60_000,
      maxBuffer: 64 * MB, // real failed-job logs run to tens of MB
    })
    .catch((err) => {
      log.warn({ err, runId }, '[ci-red] --log-failed unavailable');
      return null;
    });
  if (logText === null) return { body: null };

  const osv = await import('../../self-improvement/ci-green-keeper-osv');
  if (workflow === osv.OSV_WORKFLOW && jobName === osv.OSV_JOB_NAME) {
    const advisories = osv.extractOsvAdvisories(logText, jobName);
    if (advisories.length === 0) return { body: null };
    const { OSV_ADVISORY_LOCATION } = await import('../../memory/concern-task-spec-osv');
    return {
      body: osv.buildOsvConcernBody({ branch, jobName, url: view.url, advisories }),
      location: OSV_ADVISORY_LOCATION,
    };
  }

  const jobs = await import('../../self-improvement/ci-green-keeper-jobs');
  const { names, omitted } = jobs.extractAllFailedTestNames(logText, jobName);
  if (names.length === 0) return { body: null };
  const { failedStepNames } = await import('../../self-improvement/ci-green-keeper-filing');
  return {
    body: jobs.buildJobConcernBody({
      branch,
      workflow,
      jobName,
      stepNames: failedStepNames(job),
      testNames: names,
      testNameLimit: jobs.MAX_REFRESHED_TEST_NAMES,
      omittedCount: omitted,
      url: view.url,
    }),
  };
}

/** Body of a still-red workflow, or null when no blocking job can be listed. */
async function buildWorkflowBody(target: Target, view: CiRunView): Promise<string | null> {
  const { ADVISORY_JOBS } = await import('../../self-improvement/ci-green-keeper-jobs');
  const advisory = ADVISORY_JOBS[target.workflow];
  // Same split as the filing side: a red advisory job owns its own concern.
  const blocking = view.jobs.filter(
    (j) => isRed(j.conclusion) && (j.conclusion !== 'failure' || !advisory?.includes(j.name ?? '')),
  );
  if (blocking.length === 0) return null;
  const filing = await import('../../self-improvement/ci-green-keeper-filing');
  return filing.buildRedBody(target.branch, target.workflow, filing.describeJobs(view, blocking));
}

async function readLatest(d: CiRedDeps, target: Target): Promise<Reading> {
  const { cwd, branch, workflow, jobName } = target;
  // NOTE: the workflow is named so that other workflows cannot push it out of the window.
  const stdout = await d.gh(
    cwd,
    [
      'run',
      'list',
      `--workflow=${workflow}`,
      `--branch=${branch}`,
      '--limit',
      String(RUNS_FETCHED),
      '--json',
      'databaseId,workflowName,status,conclusion',
    ],
    { timeout: 30_000, maxBuffer: 4 * MB },
  );
  const run = (JSON.parse(stdout) as CiRun[]).find((r) => r.status === 'completed');
  if (!run || !Number.isSafeInteger(run.databaseId) || run.databaseId <= 0) {
    return { state: 'unreadable' };
  }
  const runId = run.databaseId;

  // A continue-on-error job leaves the run "success", so a job concern reads its job.
  if (jobName !== null) {
    const view = await viewRun(d, cwd, runId);
    const job = view.jobs.find((j) => j.name === jobName);
    if (job?.conclusion === 'success') return { state: 'green', runId };
    if (!job || !isRed(job.conclusion)) return { state: 'unreadable' };
    const built = await buildJobBody(d, { ...target, jobName }, runId, view, job);
    return { state: 'red', runId, url: view.url, ...built };
  }

  if (run.conclusion === 'success') return { state: 'green', runId };
  if (!isRed(run.conclusion)) return { state: 'unreadable' };
  const view = await viewRun(d, cwd, runId).catch((err) => {
    log.warn({ err, runId }, '[ci-red] run view unavailable');
    return null;
  });
  const body = view ? await buildWorkflowBody(target, view) : null;
  return { state: 'red', runId, url: view?.url, body };
}

/** The new body with one re-read section; the filed body is kept when nothing was listed. */
function withSection(
  previous: string,
  reading: { runId: number; url?: string; body: string | null },
): string {
  const cut = previous.lastIndexOf(SECTION);
  const base = reading.body ?? (cut >= 0 ? previous.slice(0, cut) : previous);
  return (
    `${base}${SECTION}\n- run: ${reading.runId}\n` +
    (reading.url ? `- 実行ログ: ${reading.url}\n` : '') +
    (reading.body === null
      ? '- 最新の run からは失敗の一覧を作れなかったため、上の一覧は以前に読み取ったものです。\n'
      : '')
  );
}

/** Act on what the run shows; true when the concern must not be promoted. */
async function applyReading(
  d: CiRedDeps,
  themeId: number,
  concern: CiRedConcern,
  target: Target,
  reading: Exclude<Reading, { state: 'unreadable' }>,
): Promise<boolean> {
  // gh can take minutes; someone may have dismissed or converted it meanwhile.
  if ((await d.getStatus(concern.id)) !== 'open') return true;

  if (reading.state === 'green') {
    // NOTE: false means it is no longer open, so there is nothing left to promote.
    if ((await d.markResolved(concern.id)) === false) return true;
    const msg = `CI で解消: run ${reading.runId} の「${target.jobName ?? target.workflow}」が成功`;
    d.record(themeId, concern.id, msg);
    log.info({ themeId, concernId: concern.id }, `[ci-red] ${msg}`);
    return true;
  }

  const content = withSection(concern.detail, reading);
  const location = concern.location ? undefined : reading.location;
  if (!(await d.writeBody(concern.id, content, location))) return true;
  concern.detail = content;
  if (location) concern.location = location;
  return false;
}

/**
 * Re-read the latest completed run of a red-CI concern before it is promoted.
 *
 * Fails OPEN: an unidentifiable concern, a failed read or a failed write returns
 * false and the caller promotes as before — unless the concern stopped being
 * open while gh was running. A refreshed body is also written back into
 * `concern`, which the caller reads after promoting.
 *
 * @param themeId - Theme the concern belongs to. / 対象テーマID
 * @param concern - The concern about to be promoted. / 起票しようとしている懸念
 * @param deps - Test overrides. / テスト用差し替え
 * @returns true when it must not be promoted. / 起票してはいけないなら true
 */
export async function refreshOrRetireCiRedConcern(
  themeId: number,
  concern: CiRedConcern,
  deps: Partial<CiRedDeps> = {},
): Promise<boolean> {
  if (concern.source !== 'ci_watch') return false;
  const d: CiRedDeps = { ...defaultDeps, ...deps };
  const failOpen = (err: unknown) =>
    log.warn({ err, concernId: concern.id }, '[ci-red] re-read failed — promoting');
  let target: Target;
  try {
    const theme = await d.readTheme(themeId);
    if (!theme?.name || !theme.workingDirectory) return false;
    const { parseCiRedTitle } = await import('../../self-improvement/ci-green-keeper-filing');
    const dedupHash = await d.readDedupHash(concern.id);
    const parsed = parseCiRedTitle(concern.title, { id: themeId, name: theme.name }, dedupHash);
    if (!parsed) return false;
    target = { cwd: theme.workingDirectory, ...parsed };
  } catch (err) {
    failOpen(err);
    return false;
  }

  try {
    const reading = await readLatest(d, target);
    if (reading.state !== 'unreadable') {
      if (await applyReading(d, themeId, concern, target, reading)) return true;
    }
  } catch (err) {
    failOpen(err);
  }
  // Every path that promotes has waited on gh, readable or not, so look again.
  // An unreadable status promotes, like every other failed read.
  const status = await d.getStatus(concern.id).catch((err) => {
    failOpen(err);
    return 'open';
  });
  return status !== 'open';
}
