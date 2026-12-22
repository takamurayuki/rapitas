/**
 * ci-red-staleness
 *
 * Re-reads the latest completed CI run right before a red-CI concern becomes a
 * task: closes it when the job is green, rewrites its body when still red. NOT
 * responsible for deciding which runs file a concern — ci-green-keeper.ts does.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';
import type { CiJob } from '../../self-improvement/ci-green-keeper-jobs';
import type { CiRun, CiRunView } from '../../self-improvement/ci-green-keeper';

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

/** Lookups and writes of this check; injectable for tests. */
export interface CiRedDeps {
  readTheme: (
    themeId: number,
  ) => Promise<{ name: string | null; workingDirectory: string | null } | null>;
  gh: (
    cwd: string,
    args: string[],
    limits: { timeout: number; maxBuffer: number },
  ) => Promise<string>;
  getStatus: (concernId: number) => Promise<string | null>;
  markResolved: (concernId: number) => Promise<unknown>;
  /** False when the concern was no longer open, so nothing was written. */
  writeBody: (concernId: number, content: string, location?: string) => Promise<boolean>;
  record: (themeId: number, concernId: number, msg: string) => void;
}

// Lazy imports: the promoter's tests mock config/database and the backlog service partially.
const defaultDeps: CiRedDeps = {
  readTheme: async (themeId) => {
    const { prisma } = await import('../../../config/database');
    return prisma.theme.findUnique({
      where: { id: themeId },
      select: { name: true, workingDirectory: true },
    });
  },
  gh: async (cwd, args, limits) => {
    const { ghPath } = await import('../auto-merge-checks');
    // ghPath() is quoted for shell use; execFile takes the bare path and no shell.
    const { stdout } = await promisify(execFile)(ghPath().replace(/"/g, ''), args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      ...limits,
    });
    return stdout;
  },
  getStatus: async (concernId) => {
    const { getConcern } = await import('../../memory/concern-backlog-service');
    return (await getConcern(concernId))?.status ?? null;
  },
  markResolved: async (concernId) => {
    const { markConcernResolved } = await import('../../memory/concern-backlog-service');
    return markConcernResolved(concernId, true);
  },
  writeBody: async (concernId, content, location) => {
    const { prisma } = await import('../../../config/database');
    let tags: string | undefined;
    if (location) {
      const row = await prisma.knowledgeEntry.findUnique({
        where: { id: concernId },
        select: { tags: true },
      });
      const kept = (JSON.parse(row?.tags || '[]') as string[]).filter((t) => !t.startsWith('loc:'));
      tags = JSON.stringify([...kept, `loc:${location}`]);
    }
    // contentHash stays: it derives from the dedupKey, not from the body.
    const { count } = await prisma.knowledgeEntry.updateMany({
      where: { id: concernId, sourceId: 'open' },
      data: { content, ...(tags ? { tags } : {}) },
    });
    return count > 0;
  },
  record: (themeId, concernId, msg) => {
    void import('../../observability')
      .then(({ logCycleEvent }) =>
        logCycleEvent('backlog.concern_stale_resolved', {
          theme: themeId,
          kind: 'concern',
          concernId,
          msg,
        }),
      )
      .catch((err) => log.warn({ err, concernId }, '[ci-red] cycle event failed'));
  },
};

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

/**
 * Re-read the latest completed run of a red-CI concern before it is promoted.
 *
 * Fails OPEN: an unidentifiable concern, a failed read or a failed write returns
 * false and the caller promotes as before. A refreshed body is also written back
 * into `concern`, which the caller reads after promoting.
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
  try {
    const theme = await d.readTheme(themeId);
    if (!theme?.name || !theme.workingDirectory) return false;
    const { parseCiRedTitle } = await import('../../self-improvement/ci-green-keeper-filing');
    const parsed = parseCiRedTitle(concern.title, theme.name);
    if (!parsed) return false;
    const reading = await readLatest(d, { cwd: theme.workingDirectory, ...parsed });
    if (reading.state === 'unreadable') return false;
    // gh can take minutes; someone may have dismissed or converted it meanwhile.
    if ((await d.getStatus(concern.id)) !== 'open') return true;

    if (reading.state === 'green') {
      // NOTE: false means it is no longer open, so there is nothing left to promote.
      if ((await d.markResolved(concern.id)) === false) return true;
      const msg = `CI で解消: run ${reading.runId} の「${parsed.jobName ?? parsed.workflow}」が成功`;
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
  } catch (err) {
    log.warn({ err, concernId: concern.id }, '[ci-red] re-read failed — promoting');
    return false;
  }
}
