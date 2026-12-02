/**
 * watch-metrics-ci-gh
 *
 * Real gh access and repository lookup for the CI watch numbers (task 1651).
 * Read-only; not responsible for judging the runs.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import type { CiMetricsDeps, CiPull, CiRunRow } from './watch-metrics-ci';

const execFileAsync = promisify(execFile);
const log = createLogger('reporting:watch-metrics-ci');

/** develop's required checks; `name` must equal the workflow file's `name:`. */
export const REQUIRED_WORKFLOWS = [
  { name: 'Test and Lint', file: 'test-lint.yml' },
  { name: 'Build Tauri App', file: 'tauri-build.yml' },
] as const;

/** Runs fetched per workflow. */
export const RUN_LIST_LIMIT = 300;

/** Runs gh with an argument array and returns stdout. */
export type GhRunner = (args: string[], cwd: string) => Promise<string>;

const runGh: GhRunner = async (args, cwd) => {
  // No shell: workflow names contain spaces, and the path needs no quotes.
  const gh = process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';
  const { stdout } = await execFileAsync(gh, args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
};

/** First theme (by id) whose working directory holds the required workflows. */
async function resolveRepo(): Promise<string | null> {
  const themes = await prisma.theme.findMany({
    where: { workingDirectory: { not: null } },
    select: { workingDirectory: true },
    orderBy: { id: 'asc' },
  });
  for (const { workingDirectory: dir } of themes) {
    if (!dir || !existsSync(join(dir, '.git'))) continue;
    if (REQUIRED_WORKFLOWS.every((w) => existsSync(join(dir, '.github', 'workflows', w.file)))) {
      return dir;
    }
  }
  return null;
}

/**
 * Build the gh-backed dependencies.
 *
 * @param run - gh runner (tests inject a fake) / gh の実行器
 * @returns Dependencies whose lookups return null on failure / 失敗時は null を返す依存
 */
export function createGhCiDeps(run: GhRunner = runGh): CiMetricsDeps {
  async function json<T>(args: string[], cwd: string): Promise<T | null> {
    try {
      return JSON.parse(await run(args, cwd)) as T;
    } catch (err) {
      log.warn({ err, command: args.slice(0, 2).join(' ') }, '[daily-report] gh lookup failed');
      return null;
    }
  }
  return {
    resolveRepo,
    async listRuns(cwd, workflow) {
      const runs = await json<CiRunRow[]>(
        [
          'run',
          'list',
          '--branch',
          'develop',
          '--event',
          'push',
          '--workflow',
          workflow,
          '--limit',
          String(RUN_LIST_LIMIT),
          '--json',
          'databaseId,headSha,displayTitle,conclusion,status,createdAt,updatedAt,attempt',
        ],
        cwd,
      );
      return Array.isArray(runs) ? runs : null;
    },
    viewAttempt: (cwd, runId, attempt) =>
      json(
        [
          'run',
          'view',
          String(runId),
          '--attempt',
          String(attempt),
          '--json',
          'conclusion,updatedAt',
        ],
        cwd,
      ),
    async commitPulls(cwd, sha) {
      if (!/^[0-9a-f]{40}$/i.test(sha)) return null;
      const pulls = await json<CiPull[]>(['api', `repos/{owner}/{repo}/commits/${sha}/pulls`], cwd);
      return Array.isArray(pulls) ? pulls : null;
    },
  };
}
