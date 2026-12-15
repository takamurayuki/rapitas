/**
 * role-route-inputs.repair-escalation テスト
 *
 * 差し戻しの記録（verify_repair とそれに続く adversarial_review_failed の指摘）
 * を原因別に分けて監査の記録（details.repairCauses）に残すことを固定する。
 * タスク1757でこの分類は段を上げなくなった（実装役は実測だけが premium にする
 * ため、どの差し戻しでも下限は standard）。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger, logger: noopLogger }));

type Row = { cause: string; metadata: string; createdAt: Date };
let transitions: Row[] = [];
let failTransitionRead = false;
const stubModel = () => ({
  findMany: () => Promise.resolve([]),
  findFirst: () => Promise.resolve(null),
  findUnique: () => Promise.resolve(null),
  count: () => Promise.resolve(0),
  groupBy: () => Promise.resolve([]),
});
mock.module('../../config/database', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, name) =>
        name === 'workflowTransition'
          ? {
              ...stubModel(),
              findMany: async (args: { where?: { cause?: { in?: string[] } } }) => {
                if (failTransitionRead) throw new Error('db down');
                const causes = args?.where?.cause?.in;
                return transitions.filter((t) => !causes || causes.includes(t.cause));
              },
            }
          : stubModel(),
    },
  ),
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('./role-provider-resolver', () => ({
  resolveRoleProviderPreferences: () => Promise.resolve({}),
  inferProviderFromModelId: mock(() => null),
}));
mock.module('./task-budget', () => ({
  resolveTaskBudgetCap: () => Promise.resolve(null),
  resolveTaskBudgetUsd: () => Promise.resolve({ budgetUsd: 25, source: 'env' as const }),
  taskBudgetHardMultiple: () => 2,
}));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: () => Promise.resolve(null) }));

const getStableSmartRoute = mock((_t: number, _r: string, _o: Record<string, unknown>) =>
  Promise.resolve({ recommendedModel: 'claude-sonnet-5-5', recommendedTier: 'standard' }),
);
mock.module('../ai/model-route-stability', () => ({ getStableSmartRoute }));

const { routeModelForRole } = await import('./role-route-inputs');
const { summarizeRepairCauses } = await import('./repair-escalation');
const { validateVerify } = await import('./phase-output-validator');

const TASK = { title: 'Rename a label', description: null, labels: '[]', themeId: null };
const optionsOfLastCall = () => getStableSmartRoute.mock.calls.at(-1)![2];
const at = (s: number) => new Date(Date.UTC(2026, 10, 10, 0, 0, s));
const bounce = (reason: string, s: number, verifyContent?: string): Row => ({
  cause: 'verify_repair',
  metadata: JSON.stringify({ attempt: 1, reason, verifyContent }),
  createdAt: at(s),
});
const juryFail = (findings: unknown[], s: number): Row => ({
  cause: 'adversarial_review_failed',
  metadata: JSON.stringify({ findings }),
  createdAt: at(s),
});
const route = (role = 'implementer') => routeModelForRole({ taskId: 7, role, task: TASK });

beforeEach(() => {
  transitions = [];
  failTransitionRead = false;
  getStableSmartRoute.mockClear();
});

describe('差し戻しの原因は記録に残し、段は上げない', () => {
  test('差し戻しが無ければ implementer は standard 下限', async () => {
    await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
  });

  test('機械ゲートの差し戻しは能力不足に分類するが、段は上げない', async () => {
    transitions = [bounce('typecheck=NG(3) test=NG(1)', 1)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(String(optionsOfLastCall().minTierReason)).toContain('ロール下限');
    expect(r.details.repairCauses).toMatchObject({ capability: 1 });
  });

  // Task 1756: the reason and claim block of 1712's bounce.
  const jobId = '675b7a82-2834-4f0c-b697-3481a12f1896';
  const notRun = `verify-claim tests-not-run: job ${jobId} has no passing, attributed test run (ran=false) «job ${jobId} has no passing, attributed test run (ran=false)»`;
  const claimOnly = [
    '```json:verify-claim',
    `{"version":1,"overall":"success","runId":"${jobId}","sha":"abc123","tests":{"ran":false,"failed":0,"passed":null}}`,
    '```',
  ].join('\n');

  test('テスト未実行の照合だけの差し戻しでは格上げしない', async () => {
    transitions = [bounce(notRun, 1, claimOnly)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ capability: 0, unfounded: 1 });
  });

  test('テスト未実行の照合でも、失敗テストの ❌ 行があれば能力不足に分類する（段は standard）', async () => {
    transitions = [bounce(notRun, 1, `| repair-cause の境界値テスト | ❌ 失敗 |\n\n${claimOnly}`)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ capability: 1 });
  });

  test('申告だけの差し戻しは実装役を上げない', async () => {
    const unclaimed = '# 検証レポート\n\n## テスト結果\n| unit | 3 passed |';
    transitions = [bounce(validateVerify(unclaimed).summary, 1, unclaimed)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ capability: 0, unfounded: 1 });
  });

  test('根拠つきの陪審指摘の差し戻しでも段は上げない', async () => {
    transitions = [
      bounce('差分レビュー不合格: null 経路で例外', 1),
      juryFail(
        [{ severity: 'blocker', summary: 'null 経路で例外', evidence: 'a.ts:3', gating: true }],
        2,
      ),
    ];
    await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
  });

  test('インフラ障害による差し戻しでは格上げしない', async () => {
    transitions = [bounce('test=NG: connect ECONNREFUSED 127.0.0.1:5432', 1)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ infrastructure: 1, capability: 0 });
  });

  test('根拠のない陪審指摘による差し戻しでは格上げしない', async () => {
    transitions = [
      bounce('差分レビュー不合格: 品質が低い', 1),
      juryFail([{ severity: 'major', summary: '品質が低い', gating: false, needsCheck: true }], 2),
    ];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ unfounded: 1, capability: 0 });
  });

  test('汎用の要約文の差し戻しは、保存済みの verify.md で環境故障と分かれば格上げしない', async () => {
    transitions = [
      {
        cause: 'verify_repair',
        metadata: JSON.stringify({
          attempt: 1,
          reason:
            'verify.md explicitly reports a failed or partial overall verdict; repair is required.',
          verifyContent: '## 全体判定\n❌ 検証失敗\n| E2E | ❌ 実行不可 | Playwright が未導入 |',
        }),
        createdAt: at(1),
      },
    ];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ infrastructure: 1, capability: 0 });
  });

  test('差し戻しの行に保存された指摘だけでも段は上げない', async () => {
    transitions = [
      {
        cause: 'verify_repair',
        metadata: JSON.stringify({
          attempt: 1,
          reason: '差分レビュー不合格: null 経路で例外',
          findings: [
            { severity: 'blocker', summary: 'null 経路で例外', evidence: 'a.ts:3', gating: true },
          ],
        }),
        createdAt: at(1),
      },
    ];
    await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
  });

  test('要件不備による差し戻しでは格上げしない', async () => {
    transitions = [bounce('受入基準2が曖昧で検証不能', 1)];
    const r = await route();
    expect(optionsOfLastCall().minTier).toBe('standard');
    expect(r.details.repairCauses).toMatchObject({ requirements: 1, capability: 0 });
  });

  test('陪審の指摘は次の差し戻しより前のものだけを対応づける', async () => {
    // The first bounce has no jury row of its own; the evidenced findings
    // belong to the SECOND bounce. Mis-pairing would count both.
    transitions = [
      bounce('差分レビュー不合格: 受入基準を満たしていません', 1),
      bounce('差分レビュー不合格: null 経路で例外', 10),
      juryFail(
        [{ severity: 'blocker', summary: 'null 経路で例外', evidence: 'a.ts:3', gating: true }],
        11,
      ),
    ];
    const r = await route();
    expect(r.details.repairCauses).toMatchObject({ capability: 1, unfounded: 1 });
  });

  test('差し戻しから離れて記録された陪審の行は対応づけない', async () => {
    // A jury row with no bounce of its own (recovery-blocked path) lands
    // minutes later; its findings must not ground the earlier bounce.
    transitions = [
      bounce('差分レビュー不合格: 受入基準を満たしていません', 1),
      juryFail(
        [{ severity: 'blocker', summary: 'null 経路で例外', evidence: 'a.ts:3', gating: true }],
        300,
      ),
    ];
    const r = await route();
    expect(r.details.repairCauses).toMatchObject({ capability: 0, unfounded: 1 });
  });

  test('集計そのものも記録が読めなければ全0を返す（投げない）', async () => {
    failTransitionRead = true;
    expect(await summarizeRepairCauses(7)).toEqual({
      capability: 0,
      infrastructure: 0,
      requirements: 0,
      unfounded: 0,
    });
  });

  test('記録が読めなくても止まらず、格上げもしない（fail open）', async () => {
    failTransitionRead = true;
    const r = await route();
    expect(r.details.fallback).toBeUndefined();
    expect(optionsOfLastCall().minTier).toBe('standard');
  });

  test('premium 抑制の暫定停止を決定記録に残す', async () => {
    const r = await route();
    expect(r.details.premiumSuppression).toBe('suspended');
  });
});
