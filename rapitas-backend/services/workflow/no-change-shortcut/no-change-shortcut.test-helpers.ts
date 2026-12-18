/**
 * no-change-shortcut.test-helpers
 *
 * Test-only: the real-SQLite harness, a real git worktree and a task at the end
 * of research, shared by the shortcut's integration tests (task 2023).
 */
import { mock } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

export const harness = installSqliteJuryHarness();
export const db = harness.db;
/** Counts how often the runner was woken after a withdrawal. */
export const runner = { started: 0 };

mock.module('../workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => ({ startProcessing: () => (runner.started += 1) }) },
}));

export const DECLARED_RESEARCH =
  '# 調査\n\n## 結論: 修正不要\n\n```json:no-change\n{"version":1,"noChange":true}\n```\n';

const dirs: string[] = [];

// The restart wait is read (and written) under RAPITAS_DATA_DIR: keep these runs off the real one.
const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-shortcut-data-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;
dirs.push(dataDir);

/** @returns A fresh repository on a task branch cut from develop / 作業ブランチ上の新しいリポジトリ */
export function makeWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rapitas-shortcut-'));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.email=t@example.com',
        '-c',
        'user.name=t',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=',
        ...args,
      ],
      { cwd: dir, stdio: 'pipe' },
    );
  git('init', '-b', 'develop');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-m', 'init');
  git('checkout', '-b', 'task');
  return dir;
}

export async function dispose(): Promise<void> {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  await harness.dispose();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

export const sha = (content: string) => createHash('sha256').update(content).digest('hex');

export async function saveFile(taskId: number, fileType: string, content: string): Promise<void> {
  const file = { content, sha256: sha(content), sizeBytes: Buffer.byteLength(content) };
  await db.workflowFile.upsert({
    where: { taskId_fileType: { taskId, fileType } },
    create: { taskId, fileType, ...file },
    update: file,
  });
}

export async function addRun(
  taskId: number,
  mode: string,
  over: { worktreePath?: string | null; modelName?: string | null; status?: string } = {},
): Promise<number> {
  const config =
    (await db.developerModeConfig.findFirst({ where: { taskId } })) ??
    (await db.developerModeConfig.create({ data: { taskId } }));
  const session = await db.agentSession.create({
    data: { configId: config.id, mode, worktreePath: over.worktreePath ?? null },
  });
  const run = await db.agentExecution.create({
    data: {
      sessionId: session.id,
      command: mode,
      status: over.status ?? 'completed',
      modelName: over.modelName ?? null,
      startedAt: new Date(),
    },
  });
  return run.id;
}

/** A researched task with a theme, a recorded worktree and a declared research.md. */
export async function seedResearched(
  over: {
    research?: string | null;
    worktree?: string | null;
    mode?: string;
    task?: Record<string, unknown>;
  } = {},
): Promise<{ taskId: number; themeId: number; worktree: string | null }> {
  const worktree = over.worktree === undefined ? makeWorktree() : over.worktree;
  const theme = await db.theme.create({
    data: { name: `t-${crypto.randomUUID()}`, defaultBranch: 'develop' },
  });
  const task = await db.task.create({
    data: {
      title: '昇格した懸念の確認',
      themeId: theme.id,
      status: 'in-progress',
      workflowStatus: 'research_done',
      workflowMode: over.mode ?? 'standard',
      ...over.task,
    },
  });
  const research = over.research === undefined ? DECLARED_RESEARCH : over.research;
  if (research != null) await saveFile(task.id, 'research', research);
  // As in production, the researcher records no worktree; `worktree` is for the later runs.
  await addRun(task.id, 'workflow-researcher');
  return { taskId: task.id, themeId: theme.id, worktree };
}

export const taskRow = (id: number) => db.task.findUniqueOrThrow({ where: { id } });

export const planRow = (taskId: number) =>
  db.workflowFile.findUnique({ where: { taskId_fileType: { taskId, fileType: 'plan' } } });

export async function causesOf(taskId: number): Promise<string[]> {
  const rows = await db.workflowTransition.findMany({
    where: { taskId },
    orderBy: { id: 'asc' },
    select: { cause: true },
  });
  return rows.map((row) => row.cause);
}
