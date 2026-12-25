/**
 * screen-diff-check
 *
 * Lists the screen files a task's diff changes (#2056), in the directory the publish step
 * commits in. A read it cannot finish is `unreadable`, never "no change".
 * Not responsible for asking the person (screen-mock-result-question.ts).
 */
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { prisma } from '../../../config';
import { createLogger } from '../../../config/logger';
import { diffBaseRef } from '../../agents/verification/verifier-changed-files';
import { runCmd } from '../../agents/verification/verify-command-runner';
import { resolvePreferredBaseBranch } from '../../task/task-resolver';
import { screenFilesOf } from './screen-file-kinds';

const log = createLogger('screen-diff-check');

/**
 * `none` lets the PR be made; the others need a person. `dir` and `base` say where the files were
 * read from, for a caller that looks closer (#2299).
 */
export type ScreenDiff =
  | { kind: 'none'; dir?: string; base?: string }
  | { kind: 'screen'; files: string[]; dir?: string; base?: string }
  | { kind: 'unreadable' };

/** The task's worktree under the theme directory, or null when there is none. */
async function taskWorktreeDir(themeDir: string, taskId: number): Promise<string | null> {
  const root = join(themeDir, '.worktrees');
  if (!existsSync(root)) return null;
  const hit = (await readdir(root)).find((name) => name.startsWith(`task-${taskId}-`));
  return hit ? join(root, hit) : null;
}

/**
 * The directory the publish step would commit in: the session's worktree, the configured
 * directory, the task's worktree, then the theme's directory. No read is swallowed here — a
 * failed one must not fall back to another tree.
 */
async function commitDir(taskId: number): Promise<string | null> {
  const session = await prisma.agentSession.findFirst({
    where: { config: { taskId }, worktreePath: { not: null } },
    orderBy: { createdAt: 'desc' },
    select: { worktreePath: true },
  });
  if (session?.worktreePath) return session.worktreePath;
  const config = await prisma.agentExecutionConfig.findUnique({ where: { taskId } });
  if (config?.workingDirectory) return config.workingDirectory;
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { theme: { select: { workingDirectory: true } } },
  });
  const themeDir = task?.theme?.workingDirectory;
  if (!themeDir) return null;
  return (await taskWorktreeDir(themeDir, taskId)) ?? themeDir;
}

/** NUL-separated paths of one git command; throws when git did not succeed. */
async function gitPaths(dir: string, args: string): Promise<string[]> {
  const result = await runCmd(`git -c core.quotepath=off ${args}`, dir);
  if (result.code !== 0) throw new Error(`git ${args} failed: ${result.stderr.slice(0, 300)}`);
  return result.stdout.split('\0').filter(Boolean);
}

/**
 * The screen files the task changed, committed or not.
 *
 * @param taskId - Task / タスク
 * @returns The files, `none`, or `unreadable`; never throws / 画面ファイル、なし、読めない。例外は投げない
 */
export async function checkScreenDiff(taskId: number): Promise<ScreenDiff> {
  try {
    const dir = await commitDir(taskId);
    // Publishing refuses a task with no directory, so no PR can come out of this.
    if (!dir) return { kind: 'none' };
    const base = await diffBaseRef(dir, await resolvePreferredBaseBranch(taskId));
    // NOTE: 'HEAD' means no fork point was found; committed work would be invisible.
    if (base === 'HEAD') return { kind: 'unreadable' };
    const changed = [
      ...(await gitPaths(dir, `diff ${base} --name-only --no-renames -z`)),
      ...(await gitPaths(dir, 'ls-files --others --exclude-standard -z')),
    ];
    const files = [...new Set(screenFilesOf(changed))];
    return files.length > 0 ? { kind: 'screen', files, dir, base } : { kind: 'none', dir, base };
  } catch (err) {
    log.warn({ err, taskId }, '[screen-diff] the diff could not be read');
    return { kind: 'unreadable' };
  }
}
