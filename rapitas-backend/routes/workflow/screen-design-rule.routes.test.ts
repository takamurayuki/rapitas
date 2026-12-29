/**
 * screen-design-rule.routes.test
 *
 * Approval files one task naming the rule, its evidence and the document;
 * rejection files none (task 2283). Called through app.handle.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import { createScreenDesignRuleRoutes } from './screen-design-rule.routes';
import type { ReviewDeps } from '../../services/workflow/screen-mock/screen-design-rule-review';
import type { CreateTaskInput } from '../../services/task/task-mutation.types';

type Row = { id: number; workspaceId: number | null; metadata: string; createdAt: Date };

let logs: Row[] = [];
let filed: (CreateTaskInput & { id: number })[] = [];
let updates: { where: { id: number }; data: Record<string, unknown> }[] = [];
// Rows written together with a filed task, as the nested create of createTask does.
let links: (Row & { action: string; taskId: number })[] = [];
let failLinkRead = false;
let failCreate = false;
let failSave = false;
let holdCreate: Promise<void> | null = null;

const deps: ReviewDeps = {
  db: {
    activityLog: {
      findMany: async (a: unknown) => {
        const { action } = (a as { where: { action: string } }).where;
        if (action !== 'screen_design_rule_filed') return logs;
        if (failLinkRead) throw new Error('read failed');
        return links;
      },
      findFirst: async (a: unknown) =>
        logs.find((l) => l.id === (a as { where: { id: number } }).where.id) ?? null,
      create: async () => ({ id: 0 }),
      update: async (a: unknown) => {
        if (failSave) throw new Error('save failed');
        const { where, data } = a as { where: { id: number }; data: { metadata: string } };
        logs.find((l) => l.id === where.id)!.metadata = data.metadata;
      },
    },
    task: {
      update: async (a: unknown) => void updates.push(a as (typeof updates)[number]),
    },
  },
  createTask: async (input) => {
    if (failCreate) throw new Error('create failed');
    if (holdCreate) await holdCreate;
    const task = { ...input, id: 500 + filed.length };
    filed.push(task);
    const record = input.originRecord;
    if (record) {
      links.push({
        id: 900 + links.length,
        workspaceId: record.workspaceId ?? null,
        createdAt: new Date(),
        action: record.action,
        metadata: record.metadata,
        taskId: task.id,
      });
    }
    return task;
  },
};
const app = new Elysia().use(createScreenDesignRuleRoutes(() => deps));

const proposal = (id: number, over: Record<string, unknown> = {}): Row => ({
  id,
  workspaceId: null,
  createdAt: new Date(),
  metadata: JSON.stringify({
    repoKey: 'rapitas',
    rule: 'ボタンは右寄せにする',
    docPath: 'docs/design/ui-design-language.md',
    evidence: [
      { id: '1:0', taskId: 1, taskTitle: 'a', text: '右寄せにして', elements: [] },
      { id: '2:0', taskId: 2, taskTitle: 'b', text: 'ボタンを右に', elements: [] },
    ],
    themeId: 7,
    workingDirectory: null,
    status: 'pending',
    filedTaskId: null,
    ...over,
  }),
});

const post = (id: number | string, action: string, source: string | null = 'ui') =>
  app.handle(
    new Request(`http://localhost/workflow/screen-design-rules/${id}/${action}`, {
      method: 'POST',
      headers: source ? { 'X-Rapitas-Source': source } : {},
    }),
  );
const pendingList = async () => {
  const res = await app.handle(new Request('http://localhost/workflow/screen-design-rules'));
  return ((await res.json()) as { proposals: { id: number }[] }).proposals.map((p) => p.id);
};

beforeEach(() => {
  logs = [proposal(1), proposal(10)];
  filed = [];
  links = [];
  failLinkRead = false;
  updates = [];
  failCreate = false;
  failSave = false;
  holdCreate = null;
});

describe('screen design rule review API', () => {
  it('承認で1件起票し却下では起票しない', async () => {
    expect((await post(1, 'approve')).status).toBe(200);
    expect(filed).toHaveLength(1);
    const task = filed[0];
    expect(task.description).toContain('ボタンは右寄せにする');
    expect(task.description).toContain('右寄せにして');
    expect(task.description).toContain('ボタンを右に');
    expect(task.description).toContain('docs/design/ui-design-language.md');
    expect(task.themeId).toBe(7);
    expect(task.title).not.toContain('右寄せ');

    expect((await post(10, 'reject')).status).toBe(200);
    expect(filed).toHaveLength(1);
    expect(await pendingList()).toEqual([]);
  });

  it('生成したプロジェクトは visual.md と作業場所を引き継ぐ', async () => {
    logs = [proposal(3, { docPath: 'docs/design/visual.md', workingDirectory: 'C:/proj/app' })];
    logs[0].workspaceId = 4;
    await post(3, 'approve');
    expect(filed[0].description).toContain('docs/design/visual.md');
    expect(updates).toEqual([
      { where: { id: 500 }, data: { workingDirectory: 'C:/proj/app', workspaceId: 4 } },
    ]);
  });

  it('承認の二重送信でも起票は1件', async () => {
    let release = () => {};
    holdCreate = new Promise<void>((resolve) => (release = resolve));
    const both = [post(1, 'approve'), post(1, 'approve')];
    release();
    const statuses = (await Promise.all(both)).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect(filed).toHaveLength(1);
  });

  it('却下後の承認は拒否する', async () => {
    await post(1, 'reject');
    expect((await post(1, 'approve')).status).toBe(409);
    expect(filed).toHaveLength(0);
  });

  it('起票に失敗したら未決のまま', async () => {
    failCreate = true;
    expect((await post(1, 'approve')).status).toBe(500);
    expect(await pendingList()).toContain(1);
  });

  it('状態の保存に失敗した後の再承認は起票済みを使う', async () => {
    failSave = true;
    expect((await post(1, 'approve')).status).toBe(500);
    failSave = false;
    expect((await post(1, 'approve')).status).toBe(200);
    expect(filed).toHaveLength(1);
  });

  it('起票済みの提案は却下できない', async () => {
    failSave = true;
    await post(1, 'approve');
    failSave = false;
    expect((await post(1, 'reject')).status).toBe(409);
    expect(await pendingList()).not.toContain(1);
  });

  it('画面以外の操作と無い提案は拒否する', async () => {
    expect((await post(1, 'approve', null)).status).toBe(403);
    expect((await post(1, 'reject', 'constructor')).status).toBe(403);
    expect((await post(99, 'approve')).status).toBe(404);
    expect((await post('abc', 'approve')).status).toBe(400);
    expect(filed).toHaveLength(0);
  });

  // Tasks that merely mention the proposal are not its filed task: only the
  // record written with the task counts.
  const marker = '[screen-design-rule-proposal:1]';
  it.each([
    ['別リポジトリのタスク説明', `別プロジェクトのメモ ${marker}`],
    ['不具合報告への引用', `この印が二重に出る: 「${marker}」`],
    ['追記タスクの複製', `${marker}\n\n決まりを1行追加してください。`],
    ['別の提案の根拠コメント', `## 根拠のコメント\n\`\`\`\n${marker}\n\`\`\``],
    ['別の決まり文', `## 決まりの1行\n\`\`\`\n${marker} を付ける\n\`\`\``],
  ])('%sに同じ文字列があっても起票し、却下もできる', async (_name, description) => {
    filed = [{ id: 42, title: '無関係', description }];
    expect((await post(1, 'approve')).status).toBe(200);
    expect(filed).toHaveLength(2);
    expect(JSON.parse(logs[0].metadata).filedTaskId).toBe(501);

    logs = [proposal(1)];
    links = [];
    expect((await post(1, 'reject')).status).toBe(200);
    expect(JSON.parse(logs[0].metadata).status).toBe('rejected');
  });

  it('別の提案の起票記録は使わない', async () => {
    await post(10, 'approve');
    expect((await post(1, 'approve')).status).toBe(200);
    expect(filed).toHaveLength(2);
  });

  it('起票記録が読めなければ起票も却下もしない', async () => {
    failLinkRead = true;
    expect((await post(1, 'approve')).status).toBe(500);
    expect((await post(1, 'reject')).status).toBe(500);
    expect(filed).toHaveLength(0);
    expect(JSON.parse(logs[0].metadata).status).toBe('pending');
  });
});
