/**
 * Reproduction (task 1624): files rewritten only by a script inside Bash must
 * be judged as file changes, not reported as 「計画したのに実行していない」.
 *
 * NOTE: Imports only modules that exist on the base commit, so the red-state
 * check fails on the assertion rather than on a missing module.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const originalDataDir = process.env.RAPITAS_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), 'script-rewrite-data-'));
process.env.RAPITAS_DATA_DIR = dataDir;

const { setupOutputHandler } = await import('../../../agents/orchestrator/execution-handlers');
const { createLogChunkManager } = await import('../../../agents/orchestrator/log-chunk-manager');
const { getDeviationDataDir, getOperationStore } = await import('../operation-store');
const { buildDeviationTimeline } = await import('../timeline-builder');
import type { AgentToolUseHandler, BaseAgent } from '../../../agents/base-agent';
import type { OutputHandlerContext } from '../../../agents/orchestrator/execution-helpers-types';

const repo = mkdtempSync(join(tmpdir(), 'script-rewrite-repo-'));
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = originalDataDir;
  rmSync(repo, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

const PLAN = [
  '```json:plan-declaration',
  '{"version":1,"files":["planned.ts"],"commands":[],"externalHosts":[]}',
  '```',
].join('\n');

describe('files rewritten by a Bash script', () => {
  test('are judged in_plan / out_of_plan instead of planned_not_executed', async () => {
    // The store must write under the injected directory, never the real logs.
    expect(getDeviationDataDir().startsWith(dataDir)).toBe(true);
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(repo, 'planned.ts'), 'old\n');
    writeFileSync(join(repo, 'extra.ts'), 'old\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');

    let toolHandler: AgentToolUseHandler | undefined;
    const agent = {
      setOutputHandler: () => {},
      setToolUseHandler: (h: AgentToolUseHandler) => {
        toolHandler = h;
      },
      execute: async () => {
        const script =
          "const fs=require('fs');for(const f of ['planned.ts','extra.ts'])fs.writeFileSync(f,'rewritten by script\\n')";
        toolHandler!('Bash', { command: `node -e "${script}"` });
        execFileSync(process.execPath, ['-e', script], { cwd: repo });
        return { success: true, output: '' };
      },
      stop: async () => {},
    } as unknown as BaseAgent;
    const prisma = {
      agentSession: { findUnique: async () => ({ worktreePath: repo }) },
      agentExecution: { updateMany: async () => ({}) },
    } as unknown as OutputHandlerContext['prisma'];
    const executionId = 162401;
    const ctx = {
      prisma,
      executionId,
      sessionId: 1,
      taskId: 1624,
      state: { status: 'running', output: '' },
    } as unknown as OutputHandlerContext;
    const logManager = createLogChunkManager({ prisma, executionId, initialSequenceNumber: 0 });

    setupOutputHandler(agent, ctx, logManager);
    await agent.execute({ id: 1, title: 't' });
    await logManager.cleanup();

    const { operations } = getOperationStore().readOperations(executionId);
    const timelineFor = (ops: typeof operations) =>
      buildDeviationTimeline({
        planContent: PLAN,
        operations: ops,
        executionTerminal: true,
        workDir: repo,
      });
    const entries = timelineFor(operations).entries;

    expect(entries.filter((e) => e.category === 'planned_not_executed')).toEqual([]);
    expect(
      entries.filter((e) => e.kind === 'file_change').map((e) => [e.category, e.display]),
    ).toEqual(
      expect.arrayContaining([
        ['in_plan', 'git: planned.ts'],
        ['out_of_plan', 'git: extra.ts'],
      ]),
    );

    // Control: with tool records only (the old behaviour) the declared file is unexecuted.
    const toolOnly = timelineFor(operations.filter((o) => o.tool !== 'git')).entries;
    expect(
      toolOnly.filter((e) => e.category === 'planned_not_executed').map((e) => e.declaredItem),
    ).toEqual(['planned.ts']);
  }, 60_000);
});
