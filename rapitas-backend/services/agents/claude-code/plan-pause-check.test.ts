/**
 * plan-pause-check.test
 *
 * Which no-code-change runs count as a legitimate pause (task 2015). The report
 * verdict is stubbed; not responsible for the report declaration itself.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  createPrismaMock,
  databaseModuleFactory,
  prismaModelMock,
} from '../../../tests/helpers/mock-database';

let workflowStatus = 'in_progress';
let planContent: string | null = null;
let planReadError: Error | null = null;
const planFindUnique = mock((_args?: unknown) => {
  if (planReadError) return Promise.reject(planReadError);
  return Promise.resolve(planContent === null ? null : { content: planContent });
});
const mockPrisma = createPrismaMock({
  task: prismaModelMock({
    findUnique: mock(() => Promise.resolve({ workflowStatus })),
    count: mock(() => Promise.resolve(0)),
  }),
  workflowFile: prismaModelMock({ findUnique: planFindUnique }),
});
mock.module('../../../config/database', () => databaseModuleFactory(mockPrisma));

const reportVerdict = mock(() => Promise.resolve({ kind: 'not_report' as string }));
mock.module('../../workflow/report-deliverable/report-declaration', () => ({
  resolveReportVerdict: reportVerdict,
}));

const { isLegitimateNoCodePause } = await import('./plan-pause-check');

const fence = (body: string) => `# plan\n\n\`\`\`json:plan-declaration\n${body}\n\`\`\`\n`;
const NO_CHANGE = fence('{"version":1,"files":[],"repositoryChanges":"none"}');
const judge = () => isLegitimateNoCodePause(1, '/work');

/** Assert a rejected plan was really read, not skipped. */
async function expectReadAndRejected(): Promise<void> {
  expect(await judge()).toBe(false);
  expect(planFindUnique).toHaveBeenCalledWith({
    where: { taskId_fileType: { taskId: 1, fileType: 'plan' } },
    select: { content: true },
  });
}

describe('isLegitimateNoCodePause', () => {
  beforeEach(() => {
    workflowStatus = 'in_progress';
    planContent = null;
    planReadError = null;
    planFindUnique.mockClear();
    reportVerdict.mockClear();
    reportVerdict.mockImplementation(() => Promise.resolve({ kind: 'not_report' }));
  });

  test('質問待ちは正当な停止', async () => {
    workflowStatus = 'awaiting_question';
    expect(await judge()).toBe(true);
  });

  test('変更0件を宣言した計画は正当な停止', async () => {
    planContent = NO_CHANGE;
    expect(await judge()).toBe(true);
  });

  test('計画が無ければ失敗のまま', async () => {
    await expectReadAndRejected();
  });

  test('宣言の無い空の files は失敗のまま', async () => {
    planContent = fence('{"version":1,"files":[]}');
    await expectReadAndRejected();
  });

  test('矛盾した宣言は認めない', async () => {
    planContent = fence('{"version":1,"files":["a.ts"],"repositoryChanges":"none"}');
    await expectReadAndRejected();
  });

  test('フェンスが2個なら認めない', async () => {
    planContent = NO_CHANGE + NO_CHANGE;
    await expectReadAndRejected();
  });

  test('宣言の読み取り失敗でも報告タスク判定に進む', async () => {
    planReadError = new Error('db down');
    reportVerdict.mockImplementation(() => Promise.resolve({ kind: 'exempt' }));
    expect(await judge()).toBe(true);
    expect(planFindUnique).toHaveBeenCalled();
    expect(reportVerdict).toHaveBeenCalled();
  });
});
