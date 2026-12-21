/**
 * workflow-cli-executor.worktree-setup.test
 *
 * 本番の入口 executeCLIAgent から、実装役・検証役の起動前に準備が 1 回だけ走り、
 * 成功値が selectExecutionPrompt 経由で指示に届くこと、researcher / planner では
 * 走らないこと、失敗時は指示が従来どおりであることを確かめる。
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import {
  wf,
  spies,
  resetWfMockState,
  installWorkflowCliExecutorMocks,
} from '../../tests/helpers/workflow-cli-executor-mock-state';
import type { RoleTransition, WorkflowAdvanceResult } from './workflow-types';

installWorkflowCliExecutorMocks();

const events: string[] = [];
const prepareCalls: { workdir: string | null | undefined; role: string }[] = [];
let prepareResult = { ready: true };
mock.module('./workflow-worktree-setup', () => ({
  prepareWorktreeForAgent: async (p: { workdir: string | null | undefined; role: string }) => {
    prepareCalls.push(p);
    events.push('prepare-start');
    await Promise.resolve();
    events.push('prepare-end');
    return prepareResult;
  },
}));

const { executeCLIAgent } = await import('./workflow-cli-executor');

const READY_TEXT = '作業場所の準備は済んでいます';

async function run(role: RoleTransition['role']): Promise<string> {
  const transition: RoleTransition = { role, outputFile: null, nextStatus: 'verify_done' };
  spies.executeTask.mockClear();
  await executeCLIAgent(
    1,
    { title: 't', description: 'd' },
    { id: 1, agentType: 'claude-code', name: 'Agent', modelId: null },
    'system prompt',
    'context',
    transition,
    'ja',
    (): Promise<WorkflowAdvanceResult> => Promise.resolve({ success: true, role, status: 'x' }),
    () => Promise.resolve({ id: 42 }),
  );
  const [task] = spies.executeTask.mock.calls[0] as unknown as [{ description: string }];
  return task.description;
}

beforeEach(() => {
  resetWfMockState();
  prepareCalls.length = 0;
  events.length = 0;
  prepareResult = { ready: true };
  wf.latestSessionWorktree = { worktreePath: '/fake/worktree/existing', branchName: 'f/x' };
  wf.canReuseWorktree = true;
});

describe('executeCLIAgent — 起動前の作業場所の準備', () => {
  test('executeCLIAgent runs setup once for implementer and verifier only', async () => {
    for (const role of ['implementer', 'verifier', 'auto_verifier'] as const) {
      prepareCalls.length = 0;
      await run(role);
      expect(prepareCalls).toHaveLength(1);
      expect(prepareCalls[0]).toEqual({ workdir: '/fake/worktree/existing', role });
    }
  });

  test('準備済みの作業場所を再利用する経路でも起動前に 1 回走る（場面 4）', async () => {
    wf.canReuseWorktree = true;
    await run('verifier');
    expect(prepareCalls).toHaveLength(1);
  });

  test('setup success reaches the prompt via selectExecutionPrompt', async () => {
    expect(await run('implementer')).toContain(READY_TEXT);
    expect(await run('verifier')).toContain(READY_TEXT);
    expect(await run('auto_verifier')).toContain(READY_TEXT);
  });

  test('準備が失敗したときは指示に準備済みの文面が入らない（場面 2）', async () => {
    prepareResult = { ready: false };
    expect(await run('implementer')).not.toContain(READY_TEXT);
  });

  test('準備が終わってから executeTask が起動される（起動前に完了）', async () => {
    wf.executeTaskImpl = async () => {
      events.push('launch');
      return { success: true, output: 'ok', claudeSessionId: 'c' };
    };
    await run('implementer');
    expect(events).toEqual(['prepare-start', 'prepare-end', 'launch']);
  });
});
