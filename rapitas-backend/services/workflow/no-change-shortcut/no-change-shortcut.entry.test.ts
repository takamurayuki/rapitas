/**
 * no-change-shortcut.entry.test
 *
 * Task 2023: a declared "no change needed" goes from research straight to the
 * verifier; anything else takes the normal path. Real SQLite and real git.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DECLARED_RESEARCH,
  addRun,
  causesOf,
  db,
  dispose,
  makeWorktree,
  planRow,
  saveFile,
  seedResearched,
  taskRow,
} from './no-change-shortcut.test-helpers';

/** Roles the orchestrator reached agent preparation with. */
const dispatched: string[] = [];
mock.module('../workflow-orchestrator-agent-prep', () => ({
  prepareAgentAndPrompt: async (_taskId: number, transition: { role: string }) => {
    dispatched.push(transition.role);
    return { done: true, result: { success: true, role: transition.role, status: 'in_progress' } };
  },
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');
const { WorkflowOrchestrator } = await import('../workflow-orchestrator');
const { startShortcut, readShortcutState } = await import('./state');

type Client = Parameters<typeof startShortcut>[0];
const client = db as unknown as Client;

afterAll(dispose);

const roleOf = async (taskId: number) => {
  const preflight = await runPreflight(taskId);
  return preflight.done ? null : preflight.transition.role;
};

describe('entering the shortcut', () => {
  test('近道に入ると検証役を起動し計画役と実装役を起動しない', async () => {
    const { taskId } = await seedResearched();
    dispatched.length = 0;

    await WorkflowOrchestrator.getInstance().advanceWorkflow(taskId);

    expect(dispatched).toEqual(['verifier']);
    expect((await taskRow(taskId)).workflowStatus).toBe('in_progress');
    expect((await planRow(taskId))?.content).toContain('"files":[]');
    expect(await causesOf(taskId)).toContain('no_change_shortcut_started');
  }, 30_000);

  test('軽量モードも実装役を飛ばして検証役になる', async () => {
    const { taskId } = await seedResearched({ mode: 'lightweight' });
    expect(['verifier', 'auto_verifier']).toContain((await roleOf(taskId))!);
  });

  test('宣言はCRLFでも読む', async () => {
    const { taskId } = await seedResearched({
      research: DECLARED_RESEARCH.replace(/\n/g, '\r\n'),
    });
    expect(await roleOf(taskId)).toBe('verifier');
  });

  test('古いplanは版に退避して書き直す', async () => {
    const { taskId } = await seedResearched();
    await saveFile(taskId, 'plan', '# 古い計画');
    await roleOf(taskId);
    const versions = await db.workflowFileVersion.findMany({ where: { taskId } });
    expect(versions.map((v) => v.content)).toContain('# 古い計画');
  });
});

describe('the normal path is unchanged', () => {
  const expectPlanner = async (taskId: number) => {
    expect(await roleOf(taskId)).toBe('planner');
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_started');
    expect((await taskRow(taskId)).workflowStatus).toBe('research_done');
  };

  test('宣言なしは計画役', async () => {
    for (const research of ['## 結論: 修正不要\n本文だけ', '', null]) {
      await expectPlanner((await seedResearched({ research })).taskId);
    }
  });

  test('宣言が2個なら近道しない', async () => {
    const block = '```json:no-change\n{"version":1,"noChange":true}\n```\n';
    await expectPlanner((await seedResearched({ research: block + block })).taskId);
  });

  /** A researched task whose earlier implementer run recorded this worktree (or none). */
  const implemented = async (worktreePath: string | null) => {
    const seeded = await seedResearched();
    await addRun(seeded.taskId, 'workflow-implementer', { worktreePath });
    return seeded;
  };

  test('差分ありは計画役', async () => {
    const worktree = makeWorktree();
    writeFileSync(join(worktree, 'b.txt'), 'new\n');
    await expectPlanner((await implemented(worktree)).taskId);
  }, 60_000);

  test('差分が読めなければ近道しない', async () => {
    await expectPlanner((await implemented(null)).taskId);
    const missing = join(process.cwd(), 'no-such-worktree-2023');
    await expectPlanner((await implemented(missing)).taskId);
  }, 60_000);

  test('作業ツリーを記録していない新しい実装の実行があれば古い記録を使わない', async () => {
    for (const mode of ['workflow-implementer', 'workflow-verifier']) {
      const seeded = await implemented(makeWorktree());
      await addRun(seeded.taskId, mode);
      await expectPlanner(seeded.taskId);
    }
  }, 60_000);

  /** Two implementer runs stamped with the same instant; the second one is the newer. */
  const tied = async (older: string | null, newer: string | null) => {
    const seeded = await implemented(older);
    await addRun(seeded.taskId, 'workflow-implementer', { worktreePath: newer });
    await db.agentSession.updateMany({
      where: { config: { taskId: seeded.taskId } },
      data: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    });
    return seeded;
  };
  const changedWorktree = () => {
    const worktree = makeWorktree();
    writeFileSync(join(worktree, 'b.txt'), 'new\n');
    return worktree;
  };

  test('同じ時刻なら後から作った記録の無い実行を使う', async () => {
    await expectPlanner((await tied(makeWorktree(), null)).taskId);
  }, 60_000);

  test('同じ時刻なら後から作った差分のある作業ツリーを読む', async () => {
    await expectPlanner((await tied(makeWorktree(), changedWorktree())).taskId);
  }, 60_000);

  test('同じ時刻でも後から作った作業ツリーが空なら検証役', async () => {
    const { taskId } = await tied(changedWorktree(), makeWorktree());
    expect(await roleOf(taskId)).toBe('verifier');
  }, 60_000);

  test('後から調査し直しても直前の実装の作業ツリーを読む', async () => {
    const worktree = makeWorktree();
    writeFileSync(join(worktree, 'b.txt'), 'new\n');
    const seeded = await implemented(worktree);
    await addRun(seeded.taskId, 'workflow-researcher');
    await expectPlanner(seeded.taskId);
  }, 60_000);

  test('調査と計画の実行しか無いタスクは作業ツリーの記録が無くても検証役', async () => {
    const seeded = await seedResearched({ worktree: null });
    await addRun(seeded.taskId, 'workflow-planner');
    expect(await roleOf(seeded.taskId)).toBe('verifier');
  }, 60_000);

  test('実行の記録が1件も無ければ近道しない', async () => {
    const { taskId } = await seedResearched({ worktree: null });
    await db.agentExecution.deleteMany({ where: { session: { config: { taskId } } } });
    await db.agentSession.deleteMany({ where: { config: { taskId } } });
    await expectPlanner(taskId);
  }, 60_000);

  test('PRがあるタスクは近道しない', async () => {
    const { taskId } = await seedResearched({ task: { githubPrId: 5 } });
    expect(await roleOf(taskId)).not.toBe('verifier');
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_started');
  });

  test('前提タスクが未完了なら近道しない', async () => {
    const { taskId } = await seedResearched();
    const open = await db.task.create({ data: { title: '前提', status: 'todo' } });
    await db.taskDependency.create({ data: { taskId, dependsOnTaskId: open.id } });
    expect(await roleOf(taskId)).not.toBe('verifier');
    expect(await causesOf(taskId)).not.toContain('no_change_shortcut_started');
  });
});

describe('starting is atomic', () => {
  test('開始のCASが外れたら印もplanも残らない', async () => {
    const { taskId } = await seedResearched();
    const started = await startShortcut(client, {
      taskId,
      researchSha256: 'x',
      expectedUpdatedAt: new Date(0),
      verifierRole: 'verifier',
    });
    expect(started).toBe(false);
    expect(await planRow(taskId)).toBeNull();
    expect(await causesOf(taskId)).toEqual([]);
  });

  test('完了後の再実行では古い印が働かない', async () => {
    const { taskId } = await seedResearched();
    await roleOf(taskId);
    expect(await readShortcutState(client, taskId)).not.toBeNull();
    await db.workflowTransition.create({
      data: { taskId, toStatus: 'completed', actor: 'system', cause: 'verify_passed' },
    });
    expect(await readShortcutState(client, taskId)).toBeNull();
    await addRun(taskId, 'workflow-researcher');
  });
});
