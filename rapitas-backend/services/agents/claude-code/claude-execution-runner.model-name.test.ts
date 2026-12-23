/**
 * claude-execution-runner.model-name テスト
 *
 * 実行の経路を通して、1回目の別名実行で CLI の解決結果を学び、2回目の実行では
 * 正式な名前が `--model` と「Model:」の両方に出ることを固定する（タスク1748）。
 * CLI は起動せず、timeline と DB は差し替える。
 */
import { afterAll, test, expect, mock, spyOn } from 'bun:test';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const stubModel = () => ({
  findMany: () => Promise.resolve([]),
  findFirst: () => Promise.resolve(null),
  findUnique: () => Promise.resolve(null),
  count: () => Promise.resolve(0),
  groupBy: () => Promise.resolve([]),
});
mock.module('../../../config/database', () => ({
  prisma: new Proxy({}, { get: () => stubModel() }),
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../workflow/role-provider-resolver', () => ({
  resolveRoleProviderPreferences: () => Promise.resolve({}),
  inferProviderFromModelId: () => null,
}));
mock.module('../../workflow/task-budget', () => ({
  resolveTaskBudgetCap: () => Promise.resolve(null),
  resolveTaskBudgetUsd: () => Promise.resolve({ budgetUsd: 25, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
}));
mock.module('../../workflow/workflow-file-utils', () => ({
  readWorkflowFile: () => Promise.resolve(null),
}));

type Row = { eventType?: string; correlationId?: string; payload: unknown; createdAt: Date };
const rows: Row[] = [];
mock.module('../../memory/timeline', () => ({
  appendEvent: async (event: Omit<Row, 'createdAt'>) => {
    rows.push({ ...event, createdAt: new Date() });
    return { id: rows.length };
  },
  queryEvents: async (options: { correlationId?: string }) => {
    const events = rows.filter((r) => r.correlationId === options.correlationId).reverse();
    return { events, total: events.length, limit: 50, offset: 0 };
  },
  deleteEvents: async () => 0,
}));
mock.module('../../ai/smart-model-router', () => ({
  getSmartRoute: async () => ({ recommendedModel: 'sonnet', recommendedTier: 'premium' }),
}));

// NOTE: The effective tier table layers the data directory's model-overrides.json on the
// shipped rows. Read an empty scratch directory, or a model switch recorded on the host
// moves the `sonnet` alias and the assertions below depend on the machine (task 2264).
const { setModelOverridesDirForTest } =
  await import('../../ai/model-tier-table/model-overrides-store');
const overridesDir = mkdtempSync(join(tmpdir(), 'claude-model-name-'));
setModelOverridesDirForTest(overridesDir);
afterAll(() => {
  setModelOverridesDirForTest(null);
  rmSync(overridesDir, { recursive: true, force: true });
});

const priority = await import('../process-priority');
const cli = await import('./cli-utils');
const monitor = await import('./idle-monitor');
const { ClaudeCodeAgent } = await import('./agent-core');
const { runClaudeExecution } = await import('./claude-execution-runner');
const { routeModelForRole } = await import('../../workflow/role-route-inputs');

/** Run one execution on the routed model against a fake CLI. */
async function execute(stdoutChunks: string[]): Promise<{ command: string; output: string }> {
  const { modelId } = await routeModelForRole({
    taskId: 1748,
    role: 'implementer',
    task: { title: 't', description: null, labels: '[]', themeId: null },
  });
  const stream = () => Object.assign(new EventEmitter(), { setEncoding() {} });
  const child = Object.assign(new EventEmitter(), { stdout: stream(), stderr: stream() });
  const spawn = spyOn(priority, 'spawnLowPriority').mockReturnValue(
    child as unknown as ChildProcess,
  );
  const path = spyOn(cli, 'getClaudePath').mockResolvedValue('claude');
  const idle = spyOn(monitor, 'startIdleMonitor').mockReturnValue({
    cleanup() {},
    recordOutput() {},
    markReceivedOutput() {},
  } as ReturnType<typeof monitor.startIdleMonitor>);
  const OriginalWorker = globalThis.Worker;
  class FakeWorker {
    postMessage() {}
    terminate() {}
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  const agent = new ClaudeCodeAgent('model-name', 'test', {
    model: modelId,
    resumeSessionId: 'session',
  });
  const output: string[] = [];
  const emit = spyOn(agent, 'emitOutputInternal').mockImplementation((line) => {
    output.push(line);
  });
  try {
    await runClaudeExecution(
      agent,
      { id: 1748, title: 'test' },
      'C:/work',
      Date.now(),
      900000,
      () => {},
      () => () => {},
    );
    for (const chunk of stdoutChunks) child.stdout.emit('data', chunk);
    await new Promise((r) => setTimeout(r, 20));
    const [command, args] = spawn.mock.calls[0] as unknown as [string, string[]];
    // buildSpawnCommand joins and cmd-escapes everything on Windows; drop the
    // quoting so one assertion fits both platforms.
    const flat = [command, ...args].join(' ').replace(/[\^"\\]/g, '');
    return { command: flat, output: output.join('') };
  } finally {
    agent.setStatusInternal('cancelled');
    child.emit('close', 0);
    spawn.mockRestore();
    path.mockRestore();
    idle.mockRestore();
    emit.mockRestore();
    globalThis.Worker = OriginalWorker;
  }
}

test('別名の実行で学んだ正式名が、次の実行の --model と「Model:」に出る', async () => {
  const line = `${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-sonnet-5-5' })}\n`;
  const first = await execute([line.slice(0, 30), line.slice(30)]);
  expect(first.output).toContain('Model: sonnet\n');
  expect(
    rows.filter((r) => r.correlationId === 'claude_alias_sonnet').map((r) => r.payload),
  ).toEqual([{ alias: 'sonnet', model: 'claude-sonnet-5-5' }]);

  const second = await execute([]);
  expect(second.command).toContain('--model claude-sonnet-5-5');
  expect(second.output).toContain('Model: claude-sonnet-5-5\n');
});
