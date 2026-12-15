/**
 * verify-repair-duplicate.new-verifier.sqlite.test
 *
 * On a real SQLite database: the failure of a verifier that ran AFTER the
 * implementer's repair is a new verdict and bounces again, even though the
 * claim names the same commit. Only the old verifier's verdict is a stale one.
 *
 * Reproduces task 1894 on 2026-12-09: the implementer leaves its repair
 * uncommitted, so both verdicts carry the base commit; every later failure was
 * recorded as `verify_repair_late_result` and the verifier ran again, forever.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  raw,
  setAfterOperation,
  disposeDatabase,
} from './task-iteration-budget.sqlite.test-support';

mock.module('./verify-self-repair-resume', () => ({
  resolveRepairCaller: () => 'http_save',
  ensureRunnerResumes: async () => {},
}));
const { attemptVerifyRepair } = await import('./verify-self-repair');

const FAIL_A = `# verify\n\n\`\`\`json:verify-claim\n${JSON.stringify({
  version: 1,
  overall: 'failure',
  runId: 'run-failure',
  sha: 'a'.repeat(40),
  tests: { ran: true, failed: 1, passed: 3 },
})}\n\`\`\`\n`;
const FIRST = 'first finding: 再現テストが停止を確かめていない';
const SECOND = 'second finding: 計画に無いファイルがある';

let taskId = 0;
let configId = 0;
beforeEach(async () => {
  setAfterOperation(null);
  for (const m of [
    'workflowTransition',
    'workflowFileVersion',
    'workflowFile',
    'agentExecution',
    'agentSession',
    'developerModeConfig',
    'activityLog',
    'task',
  ] as const)
    await (raw[m] as unknown as { deleteMany(): Promise<unknown> }).deleteMany();
  taskId = (
    await raw.task.create({
      data: { title: 'late', status: 'in-progress', workflowStatus: 'in_progress' },
    })
  ).id;
  configId = (await raw.developerModeConfig.create({ data: { taskId } })).id;
  await raw.workflowFile.create({
    data: { taskId, fileType: 'plan', content: 'plan', sha256: 'p', sizeBytes: 4 },
  });
});
afterAll(disposeDatabase);

/** An execution of one role that starts `offsetMs` from now. */
async function run(mode: 'workflow-verifier' | 'workflow-implementer', offsetMs: number) {
  const session = await raw.agentSession.create({ data: { configId, mode } });
  const at = new Date(Date.now() + offsetMs);
  return raw.agentExecution.create({
    data: { sessionId: session.id, command: mode, startedAt: at, createdAt: at },
  });
}
const saveVerify = (content: string) =>
  raw.workflowFile.upsert({
    where: { taskId_fileType: { taskId, fileType: 'verify' } },
    create: { taskId, fileType: 'verify', content, sha256: 'x', sizeBytes: 1 },
    update: { content },
  });
const count = (cause: string) => raw.workflowTransition.count({ where: { taskId, cause } });
const status = async () => (await raw.task.findUnique({ where: { id: taskId } }))?.workflowStatus;

/** The first verifier fails and the task is sent back (attempt 1). */
async function firstBounce() {
  await run('workflow-verifier', -60_000);
  await saveVerify(FAIL_A);
  const r = await attemptVerifyRepair(taskId, 'in_progress', FIRST, FAIL_A);
  expect(r.attempt).toBe(1);
  expect(await status()).toBe('plan_approved');
}

describe('a verdict after the implementer repaired', () => {
  test('修正後に始まった検証役の不合格は、同じ sha でも差し戻しとして数える', async () => {
    await firstBounce();
    await run('workflow-implementer', 1_000);
    await raw.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_approved',
        toStatus: 'in_progress',
        actor: 'system',
        cause: 'phase_completed:implementer',
      },
    });
    await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    await run('workflow-verifier', 2_000);
    await saveVerify(FAIL_A);

    const r = await attemptVerifyRepair(taskId, 'in_progress', SECOND, FAIL_A);

    expect(await count('verify_repair_late_result')).toBe(0);
    expect(await count('verify_repair')).toBe(2);
    expect(r.attempt).toBe(2);
    expect(await status()).toBe('plan_approved');
  });

  test('実装役が最新の実行のまま届いた古い検証役の不合格は、遅れた結果として何も変えない', async () => {
    await firstBounce();
    await run('workflow-implementer', 1_000);
    await raw.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
    await saveVerify(FAIL_A);

    await attemptVerifyRepair(taskId, 'in_progress', SECOND, FAIL_A);

    expect(await count('verify_repair_late_result')).toBe(1);
    expect(await count('verify_repair')).toBe(1);
    expect(await status()).toBe('in_progress');
  });
});
