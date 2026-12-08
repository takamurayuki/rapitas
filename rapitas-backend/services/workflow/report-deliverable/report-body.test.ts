/**
 * report-body.test
 *
 * The entry points that write and announce the report body (task 1868): the save
 * handler's guards, the file list, the agent directive and the MCP definition.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  addTask,
  db,
  fakeDatabaseModule,
  resetDb,
  storedContent,
} from './report-body.test-helpers';

mock.module('../../../config/database', fakeDatabaseModule);
mock.module('../role-recommender', () => ({
  recommendAgentForRole: async () => ({ agentConfigId: 5 }),
}));

const { handleSaveFile, handleGetFiles } =
  await import('../../../routes/workflow/handlers/workflow-handlers-files');
const { handleGetFile } =
  await import('../../../routes/workflow/handlers/workflow-handlers-file-read');
const { prepareAgentAndPrompt } = await import('../workflow-orchestrator-agent-prep');
const { buildGoalAnchor } = await import('../workflow-goal-anchor');
const { TASK_TOOL_DEFINITIONS } = await import('../../mcp/task-tool-definitions');

const BODY = '冒頭の段落。\n\n## 分類表\n\n| 原因 | 件数 |\n| --- | --- |\n| 環境 | 3 |\n';

const save = (taskId: number, content: string = BODY) =>
  handleSaveFile({
    params: { taskId: String(taskId), fileType: 'report' },
    body: content,
    set: { status: 200 },
  }) as Promise<{ success?: boolean; workflowStatus?: string }>;

beforeEach(resetDb);

describe('saving the report body', () => {
  test.each(['plan_approved', 'in_progress'])(
    'saves a report during implementation without a status change: %s',
    async (workflowStatus) => {
      addTask(1, { workflowStatus });
      const result = await save(1);
      expect(result).toMatchObject({ success: true, workflowStatus });
      expect(storedContent(1, 'report')).toBe(BODY);
      expect(db.statusWrites).toEqual([]);
    },
  );

  test.each(['research_done', 'plan_created', 'awaiting_question'])(
    'accepts an interim result at %s',
    async (workflowStatus) => {
      addTask(1, { workflowStatus });
      expect(await save(1)).toMatchObject({ success: true, workflowStatus });
      expect(db.statusWrites).toEqual([]);
    },
  );

  test('does not fast-forward a draft task on a report save', async () => {
    addTask(1, { workflowStatus: 'draft' });
    db.files.set('1:research', {
      id: 1,
      taskId: 1,
      fileType: 'research',
      content: `# 調査結果\n\n## 影響範囲\n\n${'依存関係とテスト戦略を確認した。'.repeat(30)}`,
      sha256: 'x',
      sizeBytes: 1,
      updatedAt: new Date(),
    });
    expect(await save(1)).toMatchObject({ success: true, workflowStatus: 'draft' });
    expect(db.statusWrites).toEqual([]);
  });

  test.each(['verify_done', 'completed'])(
    'rejects a report after verification: %s',
    async (workflowStatus) => {
      addTask(1, { workflowStatus });
      await expect(save(1)).rejects.toThrow('cannot accept "report.md"');
      expect(storedContent(1, 'report')).toBeUndefined();
    },
  );

  test.each([null, 'decision', 'pr', 'note'])(
    'rejects a report from an undeclared task: %p',
    async (deliverable) => {
      addTask(1, { deliverable });
      await expect(save(1)).rejects.toThrow('deliverable=report');
      expect(storedContent(1, 'report')).toBeUndefined();
    },
  );

  test('accepts a report inherited from the parent', async () => {
    addTask(2, { deliverable: 'report' });
    addTask(1, { deliverable: null, parentId: 2 });
    expect(await save(1)).toMatchObject({ success: true });
    expect(storedContent(1, 'report')).toBe(BODY);
  });

  test('rejects a report when the declaration cannot be read', async () => {
    addTask(1);
    db.failDeclarationRead = true;
    await expect(save(1)).rejects.toThrow('deliverable=report');
    expect(storedContent(1, 'report')).toBeUndefined();
  });

  test('keeps the text before the first heading', async () => {
    addTask(1);
    await save(1);
    expect(storedContent(1, 'report')).toStartWith('冒頭の段落。');
    expect(storedContent(1, 'report')).toBe(BODY);
  });

  test('keeps the previous report as a version', async () => {
    addTask(1);
    await save(1, '1回目の台帳');
    await save(1, '1回目の台帳\n2回目の追記');
    expect(storedContent(1, 'report')).toBe('1回目の台帳\n2回目の追記');
    expect(db.versions).toMatchObject([{ fileType: 'report', content: '1回目の台帳' }]);
  });
});

describe('announcing the report body', () => {
  test('returns the report in the file list', async () => {
    addTask(1);
    await save(1);
    const list = (await handleGetFiles({
      params: { taskId: '1' },
      set: { status: 200 },
    })) as unknown as Record<string, { type: string; exists: boolean; content?: string }>;
    expect(list.report).toMatchObject({ type: 'report', exists: true, content: BODY });
    expect(list.verify).toMatchObject({ type: 'verify', exists: false });
    expect(list.research).toMatchObject({ type: 'research', exists: false });
  });

  test('serves the whole body at the URL the sections point to', async () => {
    addTask(1);
    const long = `HEAD${'c'.repeat(30_000)}TAIL`;
    await save(1, long);
    const file = await handleGetFile({ params: { taskId: '1', fileType: 'report' } });
    expect(file).toMatchObject({ type: 'report', exists: true, content: long });
  });

  test.each(['implementer', 'verifier'] as const)(
    'tells a report task where to save the body: %s',
    async (role) => {
      addTask(1);
      const transition = { role, outputFile: 'verify', nextStatus: 'in_progress' } as never;
      const result = await prepareAgentAndPrompt(1, transition, 'plan_approved');
      if (result.done) throw new Error('unexpected early return');
      expect(result.systemPromptContent).toContain('/workflow/tasks/{taskId}/files/report');
      expect(result.systemPromptContent).toContain('全文の置き換え');
      expect(result.systemPromptContent).toContain('verify.md にも');
    },
  );

  test.each([
    ['ja', '種別 report に保存', '## 結論: 修正不要'],
    ['en', 'fileType report', '## 結論: 修正不要'],
  ] as const)('names the report body in the goal anchor: %s', async (language, where, ending) => {
    addTask(1, { goals: '["分類する"]' });
    const anchor = await buildGoalAnchor(1, { title: 'T' }, language);
    expect(anchor).toContain(where);
    expect(anchor).toContain(ending);
  });

  test('lists report as an MCP file type', () => {
    const enums = TASK_TOOL_DEFINITIONS.flatMap((tool) => {
      const props = tool.inputSchema.properties as Record<string, { enum?: string[] }>;
      return props.fileType?.enum ? [props.fileType.enum] : [];
    });
    expect(enums.length).toBeGreaterThan(0);
    for (const values of enums) expect(values).toContain('report');
  });
});
