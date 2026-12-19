/**
 * plan-post-processing テスト
 *
 * スキーマ変更を宣言したplan保存は自動承認をスキップし
 * auto_approve_blocked_forbidden_change を記録すること、スキーマ変更を含まない
 * plan保存は従来通り自動承認されること、古いoverrideがリセットされることを検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const taskUpdates: Array<Record<string, unknown>> = [];
type TaskRow = { forbiddenChangeOverride: boolean; deliverable?: string; parentId?: number | null };
let taskRow: TaskRow | null = { forbiddenChangeOverride: false };
let savedPlan: string | null = null;

// `config` is mocked too: the declaration reader imports prisma from the barrel.
let declarationFails = false;
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: () =>
        declarationFails ? Promise.reject(new Error('db down')) : Promise.resolve(taskRow),
    },
  },
}));

mock.module('../../../../config/database', () => ({
  prisma: {
    task: {
      findUnique: () => Promise.resolve(taskRow),
      update: (args: Record<string, unknown>) => {
        taskUpdates.push(args);
        return Promise.resolve({});
      },
    },
    workflowFile: {
      findFirst: async () => (savedPlan === null ? null : { content: savedPlan }),
    },
    workflowTransition: { findFirst: async () => null },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));

mock.module('../../../../config/logger', () => {
  const noop = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
  return { createLogger: () => noop, logger: noop, getBackendLogFilePath: () => '/tmp/b.log' };
});

mock.module('../../../../services/workflow/auto-run/auto-run-notifications-shared', () => ({
  notifyOnce: async () => {},
  taskLabel: async () => 'task',
}));

const recorded: Array<Record<string, unknown>> = [];
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: (t: Record<string, unknown>) => {
    recorded.push(t);
    return Promise.resolve();
  },
}));

type ApproveOpts = { autoAdvance?: boolean; onHeldApproval?: () => Promise<void> };
const maybeAutoApprovePlan = mock(async (_taskId: number, _lang: string, _opts: ApproveOpts) => ({
  autoApproved: false,
}));
mock.module('../../../../services/workflow/plan-auto-approve', () => ({
  maybeAutoApprovePlan,
}));

let splitEnabled = false;
mock.module('../../../../services/workflow/subtask-split-policy', () => ({
  isSubtaskSplitEnabled: () => splitEnabled,
}));
mock.module('../../../../services/workflow/subtask-splitter', () => ({
  analyzePlanForSplitting: () => ({ shouldSplit: true, reason: 'large' }),
  createSubtasksFromPlan: async () => ({ success: true, subtasksCreated: 1, subtaskIds: [11] }),
}));
const enqueueSubtasks = mock(async (_taskId: number) => {});
mock.module('../../../../services/workflow/ai-orchestra', () => ({
  AIOrchestra: { getInstance: () => ({ enqueueSubtasksForExecution: enqueueSubtasks }) },
}));

mock.module('../../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: () => Promise.resolve(null),
}));

// The first-plan size check (#1615) is covered by plan-post-processing.plan-split.test.ts.
mock.module('../../../../services/workflow/task-fit/task-fit-plan-split', () => ({
  settleFirstPlanFit: async () => ({ result: 'passed', rolledBack: false, metrics: null }),
}));

const { runPlanPostProcessing } = await import('./plan-post-processing');
const { resolvePlanHumanHold } = await import('../../../../services/workflow/plan-human-hold');

beforeEach(() => {
  taskUpdates.length = 0;
  recorded.length = 0;
  maybeAutoApprovePlan.mockClear();
  enqueueSubtasks.mockClear();
  splitEnabled = false;
  taskRow = { forbiddenChangeOverride: false };
  savedPlan = null;
  declarationFails = false;
});

const baseParams = {
  taskId: 1059,
  fileType: 'plan' as const,
  newStatus: 'plan_created',
  fileLanguage: 'ja' as const,
};

describe('runPlanPostProcessing — スキーマ変更を宣言したplan', () => {
  test('maybeAutoApprovePlan を呼ばず auto_approve_blocked_forbidden_change を記録する', async () => {
    const content = '対象ファイル: `rapitas-backend/prisma/schema/pause.prisma`';
    const result = await runPlanPostProcessing({ ...baseParams, content });

    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(result.autoApproved).toBe(false);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.cause).toBe('auto_approve_blocked_forbidden_change');
    expect(recorded[0]?.taskId).toBe(1059);
  });

  test('既存の forbiddenChangeOverride:true をリセットする', async () => {
    taskRow = { forbiddenChangeOverride: true };
    const content = '対象ファイル: `rapitas-backend/prisma/schema/pause.prisma`';
    await runPlanPostProcessing({ ...baseParams, content });

    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0]?.data).toEqual({ forbiddenChangeOverride: false });
  });
});

describe('runPlanPostProcessing — スキーマと保護パスを併せて変えるplan（task 1601）', () => {
  test('スキーマの記録の後に、保護パスを含む保留を最新の記録として残す', async () => {
    savedPlan = [
      '## 変更予定ファイル',
      '',
      '- `rapitas-backend/prisma/schema/pause.prisma`',
      '- `.husky/pre-commit`',
    ].join('\n');
    const result = await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(result.autoApproved).toBe(false);
    expect(recorded.map((r) => r.cause)).toEqual([
      'auto_approve_blocked_forbidden_change',
      'plan_forbidden_change_hold',
    ]);
    expect(recorded[1]?.metadata).toMatchObject({
      protectedPaths: ['rapitas-backend/prisma/schema/pause.prisma', '.husky/pre-commit'],
    });
  });
});

describe('runPlanPostProcessing — 宣言を本文より先に読む（task 1601）', () => {
  const declared = (files: string[], row: string) =>
    [
      '## 変更予定ファイル',
      '',
      row,
      '',
      '```json:plan-declaration',
      JSON.stringify({ version: 1, files }),
      '```',
    ].join('\n');

  test('安全な宣言があれば、本文のスキーマ名では止めずに自動承認へ進む', async () => {
    savedPlan = declared(
      ['src/foo.ts'],
      '| `rapitas-backend/prisma/schema/workflow.prisma` | スキーマ変更は不要 |',
    );
    maybeAutoApprovePlan.mockResolvedValueOnce({ autoApproved: true });
    const result = await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(result.autoApproved).toBe(true);
    expect(recorded).toHaveLength(0);
  });

  test('宣言にだけスキーマがあれば、自動承認を呼ばずに記録する', async () => {
    savedPlan = declared(['rapitas-backend/prisma/schema/workflow.prisma'], '- `src/foo.ts`');
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(recorded.map((r) => r.cause)).toEqual(['auto_approve_blocked_forbidden_change']);
  });
});

describe('runPlanPostProcessing — 行番号付きの引用だけのplan（task 1764）', () => {
  test('1746 と同じ形は保留を記録せず、自動承認の処理へ進む', async () => {
    savedPlan = [
      '## 設計判断の根拠',
      '',
      '| 判断 | 根拠 |',
      '| --- | --- |',
      '| 列の型を使う | `rapitas-backend/prisma/schema/workflow.prisma:175` |',
      '| 時刻の列を使う | `rapitas-backend/prisma/schema/time.prisma:56` |',
      '',
      '## 変更予定ファイル',
      '',
      '- `src/foo.ts`',
    ].join('\n');
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(0);
  });
});

describe('runPlanPostProcessing — 報告が成果物のタスク（task 1869）', () => {
  const CITED = 'rapitas-backend/prisma/schema/workflow.prisma';
  const IN_SECTION = 'rapitas-backend/prisma/schema/pause.prisma';
  const plan = (section: string) =>
    `## 既存機能チェック\n\n\`${CITED}\`\n\n## 変更予定ファイル\n\n${section}\n`;

  beforeEach(() => {
    taskRow = { forbiddenChangeOverride: false, deliverable: 'report', parentId: null };
  });

  test('report: 節の外の出典は自動承認へ進む', async () => {
    savedPlan = plan('なし');
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(0);
  });

  test('report: 節のスキーマは保存時に記録する', async () => {
    savedPlan = plan(`- \`${IN_SECTION}\``);
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(recorded.map((r) => r.cause)).toEqual(['auto_approve_blocked_forbidden_change']);
    expect(recorded[0]?.metadata).toEqual({ declaredSchemaFiles: [IN_SECTION] });
  });

  test('report: 節の外の出典では人の保留にならない', async () => {
    savedPlan = plan('なし');

    expect(await resolvePlanHumanHold(1869)).toBeNull();
  });

  test('report: 宣言を読めなければ保存時も保留を記録する', async () => {
    declarationFails = true;
    savedPlan = plan('なし');
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(maybeAutoApprovePlan).not.toHaveBeenCalled();
    expect(recorded.map((r) => r.cause)).toEqual(['auto_approve_blocked_forbidden_change']);
  });
});

describe('runPlanPostProcessing — スキーマ変更を含まないplan（回帰確認）', () => {
  test('従来通り maybeAutoApprovePlan が呼ばれる', async () => {
    const content = '対象ファイル: `src/foo.ts`';
    await runPlanPostProcessing({ ...baseParams, content });

    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(0);
  });

  test('既存の forbiddenChangeOverride:true があればリセットしてから自動承認処理を続行する', async () => {
    taskRow = { forbiddenChangeOverride: true };
    const content = '対象ファイル: `src/foo.ts`';
    await runPlanPostProcessing({ ...baseParams, content });

    expect(taskUpdates).toHaveLength(1);
    expect(taskUpdates[0]?.data).toEqual({ forbiddenChangeOverride: false });
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
  });

  test('forbiddenChangeOverride:false の場合はリセット更新を発行しない', async () => {
    taskRow = { forbiddenChangeOverride: false };
    const content = '対象ファイル: `src/foo.ts`';
    await runPlanPostProcessing({ ...baseParams, content });

    expect(taskUpdates).toHaveLength(0);
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
  });
});

describe('runPlanPostProcessing — 保留された承認の後の子タスク投入', () => {
  const content = '対象ファイル: `src/foo.ts`';

  test('分割があれば onHeldApproval が子タスクを投入する', async () => {
    splitEnabled = true;
    await runPlanPostProcessing({ ...baseParams, content });
    const opts = maybeAutoApprovePlan.mock.calls[0]?.[2];
    expect(opts?.autoAdvance).toBe(false);
    expect(enqueueSubtasks).not.toHaveBeenCalled();
    await opts?.onHeldApproval?.();
    expect(enqueueSubtasks).toHaveBeenCalledWith(1059);
  });

  test('分割がなければ onHeldApproval を渡さない', async () => {
    await runPlanPostProcessing({ ...baseParams, content });
    expect(maybeAutoApprovePlan.mock.calls[0]?.[2]?.onHeldApproval).toBeUndefined();
  });
});

function sizedPlan(items: number, files: number): string {
  const rows = Array.from({ length: files }, (_, i) => `- \`pkg/d${i}/f${i}.ts\``).join('\n');
  const checks = Array.from({ length: items }, (_, i) => `- [ ] 項目 ${i}`).join('\n');
  return `## 変更予定ファイル\n\n${rows}\n\n## 実装チェックリスト\n\n${checks}\n`;
}

describe('runPlanPostProcessing — 計画の大きさ警告（task 1540）', () => {
  const warnings = () => recorded.filter((r) => r.cause === 'plan_oversized_warning');

  test('チェックリスト 11 項目で警告が 1 件記録され、自動承認は止まらない', async () => {
    await runPlanPostProcessing({ ...baseParams, content: sizedPlan(11, 1) });
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]?.metadata).toMatchObject({ checklistItems: 11, changedFiles: 1 });
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
  });

  test('変更予定ファイル 16 件で警告が 1 件記録される', async () => {
    await runPlanPostProcessing({ ...baseParams, content: sizedPlan(1, 16) });
    expect(warnings()).toHaveLength(1);
  });

  test('境界値の 10 項目・15 ファイルでは記録されない', async () => {
    await runPlanPostProcessing({ ...baseParams, content: sizedPlan(10, 15) });
    expect(warnings()).toHaveLength(0);
    expect(maybeAutoApprovePlan).toHaveBeenCalledTimes(1);
  });

  test('plan 以外の保存では記録されない', async () => {
    await runPlanPostProcessing({
      ...baseParams,
      fileType: 'research',
      content: sizedPlan(30, 30),
    });
    expect(warnings()).toHaveLength(0);
  });
});

describe('runPlanPostProcessing — オペレーターの決定との食い違い（task 1584）', () => {
  test('質問に回った状態を保存応答の newStatus に反映する', async () => {
    maybeAutoApprovePlan.mockResolvedValueOnce({
      autoApproved: false,
      newStatus: 'awaiting_question',
    } as never);
    const result = await runPlanPostProcessing({ ...baseParams, content: 'plan' });

    expect(result.newStatus).toBe('awaiting_question');
    expect(result.autoApproved).toBe(false);
  });
});

// Task 2057: both plan-side entries (plan-human-hold.ts, plan-post-processing.ts) read the plan
// through findProtectedPlanPaths, which must not take Markdown bold for a glob.
describe('計画側の太字の箇条書きは空', () => {
  const plan = (...rows: string[]) => ['## 変更予定ファイル', '', ...rows].join('\n');

  test('plan-human-hold.ts: 太字の箇条書きだけでは人の保留にしない', async () => {
    savedPlan = plan('- **既存機能**', '- `src/foo.ts`');

    expect(await resolvePlanHumanHold(2057)).toBeNull();
  });

  test('plan-post-processing.ts: スキーマの記録に保護パスの保留を足さない', async () => {
    savedPlan = plan('- **既存機能**', '- `rapitas-backend/prisma/schema/pause.prisma`');
    await runPlanPostProcessing({ ...baseParams, content: savedPlan });

    expect(recorded.map((r) => r.cause)).toEqual(['auto_approve_blocked_forbidden_change']);
  });
});
