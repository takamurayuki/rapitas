/**
 * github-outage/sources
 *
 * The side effects the outage gate needs, behind one injectable interface: reading the status
 * page, probing a PR's head and runs through gh, and the re-kick operations (rerun, cancel,
 * update-branch, an empty commit on the same tree). Not responsible for deciding anything — see
 * classify.ts and gate.ts. Under NODE_ENV=test the defaults touch neither the network nor gh.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../../../config/logger';
import { ghExecutable, REQUIRED_WORKFLOW_FILES } from '../auto-merge-required-workflows';
import {
  QUEUED_STATES,
  STATUS_TIMEOUT_MS,
  type PrProbe,
  type RunInfo,
  type StatusSummary,
} from './classify';

const execFileAsync = promisify(execFile);
const log = createLogger('workflow:github-outage');

const STATUS_URL = 'https://www.githubstatus.com/api/v2/summary.json';
const SKIP_CI = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/i;

/** Result of an empty-commit re-kick. `moved`: the ref update lost to another push (422). */
export type EmptyCommitResult = { ok: true; sha: string } | { ok: false; moved: boolean };

/** Everything the gate does outside its own memory. */
export interface GithubOutageDeps {
  now: () => number;
  fetchStatus: () => Promise<StatusSummary | null>;
  probePr: (cwd: string, prNumber: number) => Promise<PrProbe | null>;
  rerun: (cwd: string, runId: number) => Promise<boolean>;
  cancel: (cwd: string, runId: number) => Promise<boolean>;
  updateBranch: (cwd: string, prNumber: number) => Promise<boolean>;
  /** The PR's head SHA and repository URL (for the verify-repair hold). */
  readPrHead: (cwd: string, prNumber: number) => Promise<{ sha: string; repo: string } | null>;
  createEmptyCommit: (
    cwd: string,
    ref: string,
    parentSha: string,
    message: string,
  ) => Promise<EmptyCommitResult>;
}

// NOTE: execFile takes the bare path; ghExecutable() quotes it for exec's shell on Windows.
const gh = (): string => ghExecutable().replace(/"/g, '');

async function ghJson<T>(cwd: string, args: string[]): Promise<T> {
  const { stdout } = await execFileAsync(gh(), args, { cwd, encoding: 'utf8', timeout: 30_000 });
  return JSON.parse(stdout) as T;
}

async function ghOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(gh(), args, { cwd, encoding: 'utf8', timeout: 30_000 });
    return true;
  } catch (err) {
    log.warn({ err, args: args.slice(0, 3) }, '[github-outage] gh call failed');
    return false;
  }
}

async function fetchStatusReal(): Promise<StatusSummary | null> {
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!res.ok) return null;
    return (await res.json()) as StatusSummary;
  } catch (err) {
    log.warn({ err }, '[github-outage] Status page unreadable — treated as no outage');
    return null;
  }
}

async function readRuns(cwd: string, file: string, sha: string): Promise<RunInfo[] | null> {
  try {
    const runs = await ghJson<RunInfo[]>(cwd, [
      'run', 'list', '--workflow', file, '--commit', sha, '--limit', '5',
      '--json', 'databaseId,status,conclusion,createdAt,attempt',
    ]); // prettier-ignore
    const newest = runs[0];
    if (newest && QUEUED_STATES.includes(newest.status)) {
      const view = await ghJson<{ jobs?: unknown[] }>(cwd, [
        'run', 'view', String(newest.databaseId), '--json', 'jobs',
      ]).catch(() => null); // prettier-ignore
      newest.jobCount = view && Array.isArray(view.jobs) ? view.jobs.length : null;
    }
    return runs;
  } catch {
    return null;
  }
}

async function probePrReal(cwd: string, prNumber: number): Promise<PrProbe | null> {
  try {
    const pr = await ghJson<{
      headRefOid: string;
      headRefName: string;
      baseRefName: string;
      mergeStateStatus?: string;
      url: string;
    }>(cwd, [
      'pr',
      'view',
      String(prNumber),
      '--json',
      'headRefOid,headRefName,baseRefName,mergeStateStatus,url',
    ]);
    const requiredFiles = REQUIRED_WORKFLOW_FILES.filter((f) =>
      existsSync(path.join(cwd, '.github', 'workflows', f)),
    );
    const requiredRuns: Record<string, RunInfo[] | null> = {};
    for (const f of requiredFiles) requiredRuns[f] = await readRuns(cwd, f, pr.headRefOid);
    const any = await ghJson<unknown[]>(cwd, [
      'run', 'list', '--commit', pr.headRefOid, '--limit', '5', '--json', 'databaseId',
    ]).catch(() => null); // prettier-ignore
    let skipCi = false;
    if (any && any.length === 0) {
      const commit = await ghJson<{ commit?: { message?: string } }>(cwd, [
        'api', `repos/{owner}/{repo}/commits/${pr.headRefOid}`,
      ]).catch(() => null); // prettier-ignore
      skipCi = SKIP_CI.test(commit?.commit?.message ?? '');
    }
    return {
      headSha: pr.headRefOid,
      headRef: pr.headRefName,
      baseRef: pr.baseRefName,
      repo: pr.url.split('/pull/')[0] ?? pr.url,
      mergeStateStatus: pr.mergeStateStatus ?? null,
      skipCi,
      requiredFiles,
      requiredRuns,
      anyRunCount: any ? any.length : null,
    };
  } catch (err) {
    log.warn({ err, prNumber }, '[github-outage] PR probe failed — not counted as a symptom');
    return null;
  }
}

async function createEmptyCommitReal(
  cwd: string,
  ref: string,
  parentSha: string,
  message: string,
): Promise<EmptyCommitResult> {
  try {
    const parent = await ghJson<{ commit: { tree: { sha: string } } }>(cwd, [
      'api', `repos/{owner}/{repo}/commits/${parentSha}`,
    ]); // prettier-ignore
    const created = await ghJson<{ sha: string }>(cwd, [
      'api', '-X', 'POST', 'repos/{owner}/{repo}/git/commits',
      '-f', `message=${message}`, '-f', `tree=${parent.commit.tree.sha}`, '-f', `parents[]=${parentSha}`,
    ]); // prettier-ignore
    try {
      await execFileAsync(gh(), [
        'api', '-X', 'PATCH', `repos/{owner}/{repo}/git/refs/heads/${ref}`,
        '-f', `sha=${created.sha}`, '-F', 'force=false',
      ], { cwd, encoding: 'utf8', timeout: 30_000 }); // prettier-ignore
    } catch (err) {
      // 422 = not a fast-forward: someone pushed meanwhile, which re-triggers CI by itself.
      const moved = /422|fast forward/i.test(String((err as { stderr?: string }).stderr ?? err));
      return { ok: false, moved };
    }
    return { ok: true, sha: created.sha };
  } catch (err) {
    log.warn({ err, ref }, '[github-outage] Empty commit failed');
    return { ok: false, moved: false };
  }
}

const realDeps: GithubOutageDeps = {
  now: () => Date.now(),
  fetchStatus: fetchStatusReal,
  probePr: probePrReal,
  rerun: (cwd, id) => ghOk(cwd, ['run', 'rerun', String(id)]),
  cancel: (cwd, id) => ghOk(cwd, ['run', 'cancel', String(id)]),
  updateBranch: (cwd, n) => ghOk(cwd, ['pr', 'update-branch', String(n)]),
  readPrHead: async (cwd, n) => {
    try {
      const pr = await ghJson<{ headRefOid: string; url: string }>(cwd, [
        'pr', 'view', String(n), '--json', 'headRefOid,url',
      ]); // prettier-ignore
      return { sha: pr.headRefOid, repo: pr.url.split('/pull/')[0] ?? pr.url };
    } catch {
      return null;
    }
  },
  createEmptyCommit: createEmptyCommitReal,
};

// NOTE: the watcher's existing tests import the gate through auto-merge-watcher; under test the
// defaults must never reach githubstatus.com or gh (task 1731, acceptance 7). Tests that exercise
// the gate inject fakes through gate.ts's _setGithubOutageDepsForTests.
const inertDeps: GithubOutageDeps = {
  now: () => Date.now(),
  fetchStatus: async () => null,
  probePr: async () => null,
  rerun: async () => false,
  cancel: async () => false,
  updateBranch: async () => false,
  readPrHead: async () => null,
  createEmptyCommit: async () => ({ ok: false, moved: false }),
};

/**
 * The default side effects: real ones in production, inert ones under NODE_ENV=test.
 *
 * @returns The default deps / 既定の依存
 */
export function defaultGithubOutageDeps(): GithubOutageDeps {
  return process.env.NODE_ENV === 'test' ? inertDeps : realDeps;
}
