/**
 * usage-aggregate.sqlite.test
 *
 * collectUsageReport against a real SQLite database: role x model x provider
 * values, window maxima, pre-1625 Codex rows as unrecorded, seat rows apart.
 */
import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import {
  db,
  disposeHarness,
} from '../../workflow/code-change-record/code-change-record.test-harness';

afterAll(disposeHarness);
beforeEach(async () => {
  // このハーネス専用の一時 SQLite 内だけをリセットする。
  await db.agentExecution.deleteMany();
});

const { collectUsageReport } = await import('./usage-aggregate-collect');
const NOW = new Date(2026, 11, 2, 12);
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

async function session(mode: string | null) {
  const task = await db.task.create({ data: { title: 't' } });
  const cfg = await db.developerModeConfig.create({ data: { taskId: task.id } });
  return db.agentSession.create({ data: { configId: cfg.id, mode } });
}
async function exec(sessionId: number, data: Record<string, unknown>) {
  await db.agentExecution.create({
    data: {
      sessionId,
      command: 'execute',
      status: 'completed',
      startedAt: ago(1),
      executionTimeMs: 1000,
      ...data,
    } as never,
  });
}

describe('collectUsageReport on SQLite', () => {
  test('aggregates by role/model/provider with the four token columns', async () => {
    const claude = await session('workflow-implementer');
    const codex = await session('workflow-verifier');
    const noMode = await session(null);
    const tok = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 20,
    };
    await exec(claude.id, { modelName: 'claude-sonnet-5-5', startedAt: ago(10), ...tok });
    await exec(claude.id, { modelName: 'claude-sonnet-5-5', startedAt: ago(9.5), ...tok });
    // Pre-1625 Codex rows: completed, every token column 0.
    await exec(codex.id, { modelName: 'gpt-6-astra' });
    await exec(codex.id, { modelName: 'gpt-6-astra', startedAt: ago(2) });
    // A failed zero row and a running one must not count as unrecorded.
    await exec(codex.id, { modelName: 'gpt-6-astra', status: 'failed' });
    await exec(codex.id, { modelName: 'gpt-6-astra', status: 'running' });
    // Recorded Codex row.
    await exec(codex.id, { modelName: 'gpt-6.1-sol', inputTokens: 7, outputTokens: 3 });
    // Review seat row hangs under the same session but is a separate role.
    await exec(codex.id, {
      command: 'adversarial-review',
      modelName: 'gpt-6-astra',
      output: JSON.stringify({ seatId: 'reviewer-1', juror: 'chatgpt:gpt-6-astra' }),
      inputTokens: 500,
    });
    // Outside the 7 days, and a row whose mode and provider are unknown.
    await exec(claude.id, { modelName: 'claude-sonnet-5-5', startedAt: ago(24 * 8), ...tok });
    await exec(noMode.id, { modelName: null, ...tok });
    // Exactly 7 days back is inside the window.
    await exec(claude.id, { modelName: 'claude-edge', startedAt: ago(24 * 7), ...tok });

    const rep = await collectUsageReport(NOW);
    const find = (role: string, model: string) =>
      rep.rows.find((r) => r.role === role && r.model === model)!;

    const impl = find('implementer', 'claude-sonnet-5-5');
    expect(impl).toMatchObject({
      provider: 'claude',
      executionCount: 2,
      recordedExecutionCount: 2,
      totalDurationMs: 2000,
      inputTokens: 200,
      outputTokens: 100,
      cacheReadTokens: 60,
      cacheCreationTokens: 40,
    });
    expect(impl.dailyMax).toEqual({ executionCount: 2, durationMs: 2000, tokens: 400 });
    expect(impl.hourlyMax1h).toEqual({ executionCount: 2, durationMs: 2000, tokens: 400 });
    expect(impl.maxWindow5h).toEqual({ executionCount: 2, durationMs: 2000, tokens: 400 });

    expect(find('verifier', 'gpt-6-astra')).toMatchObject({
      provider: 'openai',
      executionCount: 4,
      unrecordedExecutionCount: 2,
      zeroTokenCount: 0,
      recordedExecutionCount: 0,
      nonCompletedExecutionCount: 2,
      inputTokens: 0,
    });
    expect(find('verifier', 'gpt-6.1-sol')).toMatchObject({
      recordedExecutionCount: 1,
      inputTokens: 7,
      outputTokens: 3,
    });
    expect(find('review:reviewer-1', 'gpt-6-astra')).toMatchObject({
      provider: 'openai',
      inputTokens: 500,
    });
    expect(find('unknown', 'unknown')).toMatchObject({ provider: 'unknown', executionCount: 1 });
    expect(rep.unknown).toEqual({ roleCount: 1, providerCount: 1 });
    expect(find('implementer', 'claude-edge').executionCount).toBe(1);
    // 2 + 4 + 1 + 1 + 1 + 1 rows inside the window; the 8-day-old row is out.
    expect(rep.totals.executionCount).toBe(10);
  });

  test.each([
    ['researcher', 'gemini-3-pro', 'gemini'],
    ['planner', 'gpt-6.2-sol', 'openai'],
    ['implementer', 'claude-sonnet-5-5', 'claude'],
    ['verifier', 'gpt-6-astra', 'openai'],
    ['auto_verifier', 'gpt-6.1-sol', 'openai'],
  ])('%s の件数・時間・トークンの最大を異なる窓から独立に取る', async (role, model, provider) => {
    const s = await session(`workflow-${role}`);
    // 11/27 は件数、11/28 は時間、11/29 はトークンが最大になる。
    // 09:50 と 10:00 を含む窓で固定時刻区切りを検出し、ちょうど
    // 1時間後・5時間後の行で半開区間の終端を検証する。
    const samples = [
      [27, 9, 50, 10, 10],
      [27, 10, 0, 10, 10],
      [27, 10, 10, 10, 10],
      [27, 13, 50, 10, 10],
      [27, 14, 50, 10, 10],
      [28, 9, 50, 600, 10],
      [28, 10, 50, 400, 10],
      [28, 14, 50, 500, 10],
      [29, 9, 50, 10, 600],
      [29, 10, 50, 10, 400],
      [29, 14, 50, 10, 500],
    ];
    // 挿入順と時刻順が逆でも同じ値になる。完了時刻は別の日にし、
    // 窓の所属が completedAt ではなく startedAt で決まることも確認する。
    for (const [day, hour, minute, duration, tokens] of [...samples].reverse()) {
      await exec(s.id, {
        modelName: model,
        startedAt: new Date(2026, 10, day, hour, minute),
        completedAt: NOW,
        executionTimeMs: duration,
        inputTokens: tokens / 10,
        outputTokens: (tokens * 2) / 10,
        cacheCreationInputTokens: (tokens * 3) / 10,
        cacheReadInputTokens: (tokens * 4) / 10,
      });
    }

    const report = await collectUsageReport(NOW);
    const expected = {
      executionCount: 11,
      recordedExecutionCount: 11,
      totalDurationMs: 1580,
      inputTokens: 158,
      outputTokens: 316,
      cacheCreationTokens: 474,
      cacheReadTokens: 632,
      unrecordedExecutionCount: 0,
      zeroTokenCount: 0,
      nonCompletedExecutionCount: 0,
      dailyMax: { executionCount: 5, durationMs: 1500, tokens: 1500 },
      hourlyMax1h: { executionCount: 3, durationMs: 600, tokens: 600 },
      maxWindow5h: { executionCount: 4, durationMs: 1000, tokens: 1000 },
    };
    expect(report.rows).toEqual([{ role, model, provider, ...expected }]);
    expect(report.totals).toEqual(expected);
    expect(report.unknown).toEqual({ roleCount: 0, providerCount: 0 });
    // GET 相当の再取得で件数・最大値を二重計上しない。
    expect(await collectUsageReport(NOW)).toEqual(report);
  });

  test('ローカル暦日の境界では分け、1時間・5時間の窓は日付をまたぐ', async () => {
    const s = await session('workflow-verifier');
    await exec(s.id, {
      modelName: 'gpt-6-astra',
      startedAt: new Date(2026, 10, 30, 23, 50),
      executionTimeMs: 100,
      inputTokens: 20,
    });
    await exec(s.id, {
      modelName: 'gpt-6-astra',
      startedAt: new Date(2026, 11, 1, 0, 10),
      executionTimeMs: 200,
      inputTokens: 10,
    });
    const report = await collectUsageReport(NOW);
    expect(report.rows).toHaveLength(1);
    for (const group of [report.rows[0], report.totals]) {
      expect(group.dailyMax).toEqual({ executionCount: 1, durationMs: 200, tokens: 20 });
      expect(group.hourlyMax1h).toEqual({ executionCount: 2, durationMs: 300, tokens: 30 });
      expect(group.maxWindow5h).toEqual({ executionCount: 2, durationMs: 300, tokens: 30 });
    }
  });
});
