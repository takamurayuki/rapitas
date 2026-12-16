/**
 * dependency-pr-fix-task-deps
 *
 * The real gh, DB and gate-file wiring of the dependency PR fix task job.
 * Not responsible for any decision; tests replace this whole object.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '../../config/database';
import { createTask } from '../task/task-mutations';
import { listAutoRunThemes } from './repo-theme-selection';
import { readFileSync } from 'node:fs';
import {
  QUALITY_GATES_FILE,
  loadQualityGateBlockingChecks,
} from '../workflow/quality-gates-definition';
import { MARKER_PREFIX } from './dependency-pr-fix-tasks';
import type { DependencyPrJobDeps } from './dependency-pr-fix-task-job';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
/** Page size of the PR list; a full page may hide more, so the job treats it as unreadable. */
export const PR_LIST_LIMIT = 100;

function ghBinary(): string {
  return process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : 'gh';
}

async function gh(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync(ghBinary(), args, {
    cwd,
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

/**
 * Builds the PR reader on top of a gh runner.
 *
 * @param runGh - Runs gh with the given args and returns stdout / gh 実行関数
 * @returns A fetchPullRequests that throws on output that is not JSON / 取得関数
 */
export function createGhFetchPullRequests(
  runGh: (args: string[]) => Promise<string>,
): DependencyPrJobDeps['fetchPullRequests'] {
  return async (repo) =>
    JSON.parse(
      await runGh([
        'pr',
        'list',
        '--repo',
        repo,
        '--state',
        'open',
        '--author',
        'app/dependabot',
        '--limit',
        String(PR_LIST_LIMIT),
        '--json',
        'number,title,url,statusCheckRollup',
      ]),
    ) as unknown;
}

const TASK_SELECT = { id: true, description: true, status: true, workflowStatus: true } as const;

/** Names of the `required` checks; the loader above merges them with `conditional` ones. */
function readRequiredCheckNames(): string[] {
  const parsed = JSON.parse(readFileSync(QUALITY_GATES_FILE, 'utf8')) as {
    checks?: { name?: unknown; mode?: unknown }[];
  };
  return (parsed.checks ?? []).flatMap((c) =>
    c.mode === 'required' && typeof c.name === 'string' ? [c.name] : [],
  );
}

export function defaultDeps(): DependencyPrJobDeps {
  return {
    resolveRepo: async (workingDirectory) => {
      const out = await gh(
        ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'],
        workingDirectory,
      );
      return out.trim() || null;
    },
    listEnabledThemes: () => listAutoRunThemes('dependency_pr_fix_tasks'),
    fetchPullRequests: createGhFetchPullRequests((args) => gh(args)),
    loadBlockingChecks: async () => {
      const gates = loadQualityGateBlockingChecks();
      if (!gates.ok) throw new Error(gates.reason);
      return { blocking: gates.names, required: readRequiredCheckNames() };
    },
    listFixTasks: () =>
      prisma.task.findMany({
        where: { description: { startsWith: MARKER_PREFIX } },
        select: TASK_SELECT,
      }),
    createTask: (input) => createTask(prisma, input),
    getFixTask: (id) => prisma.task.findUnique({ where: { id }, select: TASK_SELECT }),
    // NOTE: One conditional write, so a task started after the last read is never cancelled.
    cancelTask: async (id) => {
      const { count } = await prisma.task.updateMany({
        where: {
          id,
          status: 'todo',
          OR: [{ workflowStatus: null }, { workflowStatus: 'draft' }],
        },
        data: { status: 'cancelled' },
      });
      return count > 0;
    },
  };
}
