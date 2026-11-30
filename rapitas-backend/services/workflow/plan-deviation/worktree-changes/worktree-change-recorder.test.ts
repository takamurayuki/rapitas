/**
 * worktree-change-recorder tests — boundaries of the measured interval and the
 * stop request that arrives while the start is still being measured.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'wt-recorder-data-'));
process.env.RAPITAS_DATA_DIR = dataDir;

const { attachWorktreeChangeRecording } = await import('.');
const { createLogChunkManager } = await import('../../../agents/orchestrator/log-chunk-manager');
const { getDeviationDataDir, getOperationStore } = await import('../operation-store');
import type { AgentExecutionResult, BaseAgent } from '../../../agents/base-agent';
import type { OutputHandlerContext } from '../../../agents/orchestrator/execution-helpers-types';

const dirs: string[] = [dataDir];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd });
const write = (cwd: string, name: string, body: string) => writeFileSync(join(cwd, name), body);

let repo: string;
let nextId = 162500;
beforeEach(() => {
  nextId += 1;
  repo = tempDir('wt-recorder-repo-');
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'test');
  write(repo, 'kept.ts', 'old\n');
  write(repo, 'gone.ts', 'old\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fakeAgent(work: () => void = () => {}) {
  const calls = { execute: 0, stop: 0 };
  const agent = {
    execute: async (): Promise<AgentExecutionResult> => {
      calls.execute += 1;
      work();
      return { success: true, output: 'ran' };
    },
    stop: async () => {
      calls.stop += 1;
    },
  } as unknown as BaseAgent;
  return { agent, calls };
}

function setup(findUnique: (() => Promise<unknown>) | null, status = 'running') {
  const prisma = (findUnique
    ? { agentSession: { findUnique } }
    : {}) as unknown as OutputHandlerContext['prisma'];
  const ctx = {
    prisma,
    executionId: nextId,
    sessionId: 1,
    state: { status, output: 'so far' },
  } as unknown as OutputHandlerContext;
  const logManager = createLogChunkManager({
    prisma,
    executionId: nextId,
    initialSequenceNumber: 0,
  });
  return { ctx, logManager };
}

const worktree = (path: string | null) => async () => ({ worktreePath: path });
const task = { id: 1, title: 't' };
const recorded = () =>
  getOperationStore()
    .readOperations(nextId)
    .operations.map((o) => o.features.path)
    .sort();

describe('attachWorktreeChangeRecording', () => {
  test('writes only under the injected data directory', () => {
    expect(getDeviationDataDir().startsWith(dataDir)).toBe(true);
  });

  test('excludes changes made before the run, includes commits and deletions made during it', async () => {
    write(repo, 'before.ts', 'dirty before the run\n');
    const { agent } = fakeAgent(() => {
      write(repo, 'committed.ts', 'new\n');
      git(repo, 'add', 'committed.ts');
      git(repo, 'commit', '-q', '-m', 'during the run');
      rmSync(join(repo, 'gone.ts'));
    });
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(agent, ctx, logManager);
    await agent.execute(task);
    await logManager.cleanup();
    expect(recorded()).toEqual(['committed.ts', 'gone.ts']);
  }, 60_000);

  test('records nothing when nothing changed', async () => {
    const { agent } = fakeAgent();
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(agent, ctx, logManager);
    await agent.execute(task);
    await logManager.cleanup();
    expect(recorded()).toEqual([]);
  }, 60_000);

  test.each([
    ['no worktreePath', () => setup(worktree(null))],
    ['no session row', () => setup(async () => null)],
    ['session lookup failure', () => setup(async () => Promise.reject(new Error('db down')))],
    ['not a git directory', () => setup(worktree(tempDir('wt-recorder-plain-')))],
    ['missing directory', () => setup(worktree(join(dataDir, 'no-such-dir')))],
    ['no prisma', () => setup(null)],
  ])(
    '%s → the agent still runs and nothing is recorded',
    async (_label, make) => {
      const { agent, calls } = fakeAgent(() => write(repo, 'kept.ts', 'changed by run\n'));
      const { ctx, logManager } = make();
      attachWorktreeChangeRecording(agent, ctx, logManager);
      const result = await agent.execute(task);
      await logManager.cleanup();
      expect(result.output).toBe('ran');
      expect(calls.execute).toBe(1);
      expect(recorded()).toEqual([]);
    },
    60_000,
  );

  test('the worktree removed during the run → cleanup resolves, nothing recorded', async () => {
    const { agent } = fakeAgent(() => rmSync(repo, { recursive: true, force: true }));
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(agent, ctx, logManager);
    await agent.execute(task);
    await logManager.cleanup();
    expect(recorded()).toEqual([]);
  }, 60_000);

  test('execute never called → cleanup records nothing', async () => {
    const { agent } = fakeAgent();
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(agent, ctx, logManager);
    write(repo, 'kept.ts', 'changed outside any run\n');
    await logManager.cleanup();
    expect(recorded()).toEqual([]);
  }, 60_000);

  test('an agent without execute is left alone', () => {
    const agent = {} as unknown as BaseAgent;
    const { ctx, logManager } = setup(worktree(repo));
    expect(() => attachWorktreeChangeRecording(agent, ctx, logManager)).not.toThrow();
    expect((agent as { execute?: unknown }).execute).toBeUndefined();
    return logManager.cleanup();
  });

  test('stop while the start is being measured → the original execute is not called', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { agent, calls } = fakeAgent();
    const { ctx, logManager } = setup(async () => {
      await gate;
      return { worktreePath: repo };
    });
    attachWorktreeChangeRecording(agent, ctx, logManager);
    const running = agent.execute(task);
    await agent.stop();
    release();
    expect(await running).toEqual({
      success: false,
      output: 'so far',
      failureType: 'cancelled',
      errorMessage: 'Execution stopped before start',
    });
    expect(calls).toEqual({ execute: 0, stop: 1 });
    await logManager.cleanup();
    expect(recorded()).toEqual([]);
  }, 60_000);

  test('a cancelled state before the start → the original execute is not called', async () => {
    const { agent, calls } = fakeAgent();
    const { ctx, logManager } = setup(worktree(repo), 'cancelled');
    attachWorktreeChangeRecording(agent, ctx, logManager);
    expect((await agent.execute(task)).failureType).toBe('cancelled');
    expect(calls.execute).toBe(0);
    await logManager.cleanup();
  }, 60_000);

  test('a stop after one run does not block a later execute of the same agent', async () => {
    const { agent, calls } = fakeAgent();
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(agent, ctx, logManager);
    await agent.execute(task);
    await agent.stop();
    await agent.execute(task);
    expect(calls.execute).toBe(2);
    await logManager.cleanup();
  }, 60_000);

  test('re-attaching (fallback) keeps the first start and wraps each agent once', async () => {
    const first = fakeAgent(() => write(repo, 'first.ts', 'primary\n'));
    const second = fakeAgent(() => write(repo, 'second.ts', 'fallback\n'));
    const { ctx, logManager } = setup(worktree(repo));
    attachWorktreeChangeRecording(first.agent, ctx, logManager);
    await first.agent.execute(task);
    attachWorktreeChangeRecording(second.agent, ctx, logManager);
    attachWorktreeChangeRecording(second.agent, ctx, logManager);
    await second.agent.execute(task);
    await second.agent.stop();
    expect(second.calls).toEqual({ execute: 1, stop: 1 });
    await logManager.cleanup();
    expect(recorded()).toEqual(['first.ts', 'second.ts']);
  }, 60_000);

  test('two intervals of one execution add each path once and skip the gap between them', async () => {
    const runInterval = async (work: () => void) => {
      const { agent } = fakeAgent(work);
      const { ctx, logManager } = setup(worktree(repo));
      attachWorktreeChangeRecording(agent, ctx, logManager);
      await agent.execute(task);
      await logManager.cleanup();
    };
    await runInterval(() => write(repo, 'kept.ts', 'first interval\n'));
    write(repo, 'gap.ts', 'between the intervals\n');
    await runInterval(() => {
      write(repo, 'kept.ts', 'second interval\n');
      write(repo, 'later.ts', 'second interval\n');
    });
    expect(recorded()).toEqual(['kept.ts', 'later.ts']);
  }, 60_000);
});
