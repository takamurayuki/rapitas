/**
 * workflow-handlers-plan.schema-section.test
 *
 * Which plan bodies WITHOUT a `json:plan-declaration` fence make handleApprovePlan
 * require the schema-change override (task 1764): every case except schema files
 * that appear only as line-numbered citations outside the changed-files sections.
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const mockFindUnique = mock(() => Promise.resolve(null as unknown));
const mockUpdate = mock(() => Promise.resolve({ id: 1, workflowStatus: 'plan_approved' }));
const mockPrisma = {
  task: { findUnique: mockFindUnique, update: mockUpdate, count: () => Promise.resolve(0) },
  activityLog: { create: () => Promise.resolve({}) },
};
mock.module('../../../config', () => ({ prisma: mockPrisma }));
mock.module('../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../../services/workflow/transition-recorder', () => ({
  recordTransition: () => Promise.resolve(),
}));
mock.module('../../../services/workflow/workflow-invariants', () => ({
  previewMissingFilesForStatus: () => Promise.resolve([] as string[]),
}));
mock.module('../../../middleware/error-handler', () => {
  class NamedError extends Error {}
  return {
    parseId: () => 1,
    ValidationError: class ValidationError extends NamedError {},
    NotFoundError: class NotFoundError extends NamedError {},
  };
});
mock.module('../core/workflow-helpers', () => ({
  VALID_WORKFLOW_STATUSES: ['draft', 'plan_created', 'plan_approved'] as const,
}));

let planContentForApproval = '';
mock.module('../../../services/workflow/workflow-file-utils', () => ({
  readWorkflowFile: () => Promise.resolve(planContentForApproval),
}));
mock.module('../../../services/memory/decision-journal', () => ({
  recordPlanDecision: () => Promise.resolve(),
}));
mock.module('../../../services/workflow/auto-run/theme-auto-run-scheduler', () => ({
  ThemeAutoRunScheduler: { getInstance: () => ({ onPlanApproved: () => Promise.resolve() }) },
}));
mock.module('../../../services/workflow/plan-approval-queue-sync', () => ({
  syncAfterPlanApprovalAndNotifyTheme: () => Promise.resolve({ released: 1 }),
}));
mock.module('../../../services/workflow/ai-orchestra', () => ({
  AIOrchestra: {
    getInstance: () => ({
      enqueueSubtasksForExecution: () => Promise.resolve(),
      handlePlanApproved: () => Promise.resolve(),
    }),
  },
}));
mock.module('../../../services/workflow/workflow-orchestrator', () => ({
  WorkflowOrchestrator: {
    getInstance: () => ({ advanceWorkflow: () => Promise.resolve({ success: true }) }),
  },
}));
mock.module('../../../services/system/prompt-language-store', () => ({
  readPromptLanguage: () => 'ja',
}));

import { handleApprovePlan } from './workflow-handlers-plan';

const SCHEMA = 'rapitas-backend/prisma/schema/x.prisma';
const SERVICE = 'rapitas-backend/services/workflow/foo.ts';

const table = (heading: string, ...files: string[]) =>
  [
    heading,
    '',
    '| ファイル | 内容 |',
    '| --- | --- |',
    ...files.map((file) => `| \`${file}\` | 直す |`),
    '',
  ].join('\n');
const changed = (...files: string[]) => table('## 変更予定ファイル', ...files);
const design = (...rows: string[]) =>
  ['## 設計判断の根拠', '', '| 判断 | 根拠 |', '| --- | --- |', ...rows, ''].join('\n');
const citation = design(`| 今の定義 | \`${SCHEMA}:175\` |`);
// 行番号付きのパスだけを使う。行番号が無いと、節の判定が壊れていても止まるため。
const cited = `${SCHEMA}:1`;
const W = '`rapitas-backend/prisma/schema/workflow.prisma:175`';
const T = '`rapitas-backend/prisma/schema/time.prisma:56`';
const sameRow = (left: string, right: string) =>
  design(`| ${left} | ${right} |`) + changed(SERVICE);
// 変更の節は閉じてから置き、新規作成は箇条書きにする。節内のままや、表の「直す」(条件4)で
// 止まると、見出しの読み落としを検出できないため。
const afterFence = (...fence: string[]) =>
  [citation, changed(SERVICE), '## 注意', ...fence, '## 新規作成ファイル', `- \`${cited}\``].join(
    '\n',
  );

function approve(plan: string, declaration?: { deliverable: string; parentId: null }) {
  planContentForApproval = plan;
  mockFindUnique.mockResolvedValueOnce({ id: 1, workflowStatus: 'plan_created' });
  // The declaration read follows the workflow-state read.
  if (declaration) mockFindUnique.mockResolvedValueOnce(declaration);
  return handleApprovePlan({
    params: { taskId: '1' },
    body: { approved: true },
    headers: { 'x-rapitas-source': 'ui' },
    set: { status: 200 },
  });
}

async function expectApprovedWithoutOverride(plan: string) {
  expect(await approve(plan)).toMatchObject({ success: true });
  expect(mockUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.not.objectContaining({ forbiddenChangeOverride: true }),
    }),
  );
}

async function expectRefused(plan: string) {
  await expect(approve(plan)).rejects.toThrow(/overrideForbiddenChange/);
  expect(mockUpdate).not.toHaveBeenCalled();
}

beforeEach(() => {
  mockFindUnique.mockReset();
  mockUpdate.mockClear();
});

describe('handleApprovePlan — schema check without a declaration (task 1764)', () => {
  test.each([
    ['変更予定の表にある', changed(SERVICE, SCHEMA)],
    ['変更予定の表に行番号付きである', changed(SERVICE, `${SCHEMA}:3`)],
    ['新規作成の下位見出しの表にある', changed(SERVICE) + table('### 新規作成', cited)],
    ['別の新規作成ファイルの節にある', changed(SERVICE) + table('## 新規作成ファイル', cited)],
    [
      '「変更しない」の行に行番号が無い',
      changed(SERVICE) + citation + `- \`${SCHEMA}\` は変更しない\n`,
    ],
    [
      '「変えない」の行に行番号が無い',
      citation + changed(SERVICE) + `## 注意\n\n- \`${SCHEMA}\` は変えない\n`,
    ],
    [
      '確認項目に行番号が無い',
      citation + changed(SERVICE) + `## 完了条件\n\n- [ ] \`${SCHEMA}\` に差分が無い\n`,
    ],
    [
      '引用と同じ行の別セルに変更の記述がある',
      design(`| 列を追加する | \`${SCHEMA}:175\` |`) + changed(SERVICE),
    ],
    ['別セルに変更の記述(同じ引用)', sameRow(W, `${W} に列を追加する`)],
    ['別セルに変更の記述(別の引用)', sameRow(W, `${T} に列を追加する`)],
    ['別セルに変更の記述(セル順の交換)', sameRow(`${T} に列を追加する`, W)],
    ['4連フェンス内の3連の後の新規作成', afterFence('````', '```', '````')],
    ['バッククォート内のチルダの後の新規作成', afterFence('```', '~~~', '```')],
    ['チルダ内のバッククォートの後の新規作成', afterFence('~~~', '```', '~~~')],
    ['変更の節が無い', citation],
    ['変更の節にファイルが無い', `## 変更予定ファイル\n\n追って書く\n\n${citation}`],
  ])('上書きが必要: %s', async (_name, plan) => {
    await expectRefused(plan);
  });

  test('引用だけで節に無ければ上書きは不要', async () => {
    await expectApprovedWithoutOverride(citation + changed(SERVICE));
  });

  test('タスク1746と同じ形の計画は上書きなしで承認できる', async () => {
    const plan = [
      '# 実装計画',
      '',
      'スキーマは変えない。',
      '',
      design(
        '| 列の型を使う | `rapitas-backend/prisma/schema/workflow.prisma:175` |',
        '| 時刻の列を使う | `rapitas-backend/prisma/schema/time.prisma:56` |',
      ),
      changed(SERVICE, 'rapitas-backend/services/workflow/foo.test.ts'),
      '## 完了条件\n\n- [ ] 対象テストが通る\n',
    ].join('\n');
    await expectApprovedWithoutOverride(plan);
  });
});

describe('handleApprovePlan — report deliverable (task 1869)', () => {
  const report = { deliverable: 'report', parentId: null };
  const cite = `## 既存機能チェック\n\n\`${SCHEMA}\`\n\n`;

  test('report: 節の外の出典は上書きなしで承認できる', async () => {
    const plan = `${cite}## 変更予定ファイル\n\nなし\n`;
    expect(await approve(plan, report)).toMatchObject({ success: true });
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.objectContaining({ forbiddenChangeOverride: true }),
      }),
    );
  });

  test('report: 節のスキーマは上書きを要求する', async () => {
    await expect(approve(cite + changed(SCHEMA), report)).rejects.toThrow(
      /overrideForbiddenChange/,
    );
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test('report: 宣言を読めなければ上書きを要求する', async () => {
    planContentForApproval = `${cite}## 変更予定ファイル\n\nなし\n`;
    mockFindUnique
      .mockResolvedValueOnce({ id: 1, workflowStatus: 'plan_created' })
      .mockRejectedValueOnce(new Error('db down'));
    await expect(
      handleApprovePlan({
        params: { taskId: '1' },
        body: { approved: true },
        headers: { 'x-rapitas-source': 'ui' },
        set: { status: 200 },
      }),
    ).rejects.toThrow(/overrideForbiddenChange/);
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
