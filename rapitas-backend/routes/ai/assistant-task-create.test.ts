/**
 * assistant-task-create tests (task 1604)
 *
 * The confirmed create with the supervisor-grade draft: nothing is filed
 * before the person confirms, and once they do the task is filed with its
 * priority, its prerequisites and the two fixed criteria in the jury's
 * column. Asserted on the calls the route made, not only its response.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

let created: Record<string, unknown>[] = [];
let audited: Record<string, unknown>[] = [];
let prerequisiteCalls: Array<{ taskId: number; ids: number[] }> = [];
let prerequisiteResult: { ok: true; ids: number[] } | { ok: false; code: string; message: string } =
  { ok: true, ids: [] };

mock.module('../../config/database', () => ({
  prisma: {
    assistantAction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audited.push(data);
        return { id: audited.length };
      },
    },
    taskCompanion: { updateMany: async () => ({ count: 1 }) },
  },
  ensureDatabaseConnection: async () => {},
}));

mock.module('../../services/task/task-mutations', () => ({
  createTask: async (_prisma: unknown, data: Record<string, unknown>) => {
    created.push(data);
    return { id: 321, ...data };
  },
}));

const { createAssistantTaskCreateRoutes } = await import('./assistant-task-create');
const { FIXED_CRITERIA, buildSupervisorDraft } =
  await import('../../services/assistant/supervisor-draft');
const { COMPLETENESS_CRITERIA, ISOLATION_CAUTION } =
  await import('../../services/assistant/supervisor-draft-criteria');
const { source } = await import('../../services/assistant/status/status-source.fixture');

const app = new Elysia({ prefix: '/assistant' }).use(
  createAssistantTaskCreateRoutes({
    setPrerequisites: async (taskId, ids) => {
      prerequisiteCalls.push({ taskId, ids });
      return prerequisiteResult;
    },
  }),
);

async function create(body: unknown) {
  const res = await app.handle(
    new Request('http://localhost/assistant/task-create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const TASK = {
  title: '差し戻しを減らす',
  themeId: 1,
  priority: 'high',
  dependsOn: [1600, 1588],
  draftKind: 'supervisor',
  acceptanceCriteria: ['差し戻しの理由が種類ごとに数えられることをテストで示す'],
};

beforeEach(() => {
  created = [];
  audited = [];
  prerequisiteCalls = [];
  prerequisiteResult = { ok: true, ids: [1600, 1588] };
});

describe('POST /assistant/task-create with a supervisor-grade draft', () => {
  test('files nothing and registers no dependency before the person confirms', async () => {
    const { status, json } = await create({ confirmed: false, task: TASK });
    expect(status).toBe(400);
    expect(json.error).toBe('confirmation_required');
    expect(created).toEqual([]);
    expect(prerequisiteCalls).toEqual([]);
  });

  test('once confirmed, files the task with its priority and prerequisites', async () => {
    const { status, json } = await create({ confirmed: true, task: TASK });
    expect(status).toBe(200);
    expect(json.id).toBe(321);
    expect(created[0]).toMatchObject({ title: '差し戻しを減らす', priority: 'high' });
    expect(prerequisiteCalls).toEqual([{ taskId: 321, ids: [1600, 1588] }]);
    expect(json.dependencyError).toBeUndefined();
  });

  test('the fixed criteria stay in the jury column even when the card lost them', async () => {
    await create({ confirmed: true, task: TASK });
    const ac = created[0].acceptanceCriteria as string[];
    expect(ac.slice(0, 2)).toEqual([...FIXED_CRITERIA]);
    expect(ac).toContain(TASK.acceptanceCriteria[0]);
    expect(created[0].userAcceptanceChecks as string[]).not.toContain(FIXED_CRITERIA[0]);
  });

  test('a refused dependency keeps the task and says what failed', async () => {
    prerequisiteResult = { ok: false, code: 'cycle', message: '循環になります' };
    const { status, json } = await create({ confirmed: true, task: TASK });
    expect(status).toBe(200);
    expect(json.id).toBe(321);
    expect(json.dependencyError).toBe('循環になります');
    expect(created).toHaveLength(1);
  });

  test('a plain draft without draftKind is filed as before, with no fixed criteria added', async () => {
    const { draftKind: _k, dependsOn: _d, ...plain } = TASK;
    await create({ confirmed: true, task: plain });
    const ac = created[0].acceptanceCriteria as string[];
    expect(ac).not.toContain(FIXED_CRITERIA[0]);
    expect(prerequisiteCalls).toEqual([]);
  });
});

describe('POST /assistant/task-create and the completeness criteria (task 1744)', () => {
  const HEAD = [...FIXED_CRITERIA, ...COMPLETENESS_CRITERIA];
  const PROPOSED = '結果が一覧に表示されることをテストで示す';
  const base = { themeId: 1, draftKind: 'supervisor', acceptanceCriteria: [PROPOSED] };

  async function filed(task: Record<string, unknown>) {
    const { status } = await create({ confirmed: true, task: { ...base, ...task } });
    expect(status).toBe(200);
    return {
      jury: created[0].acceptanceCriteria as string[],
      person: created[0].userAcceptanceChecks as string[],
    };
  }

  test.each([
    '残った開発プロセスを停止する',
    '不要なブランチを消す',
    '古い一時ファイルを掃除する',
    'DB の行と実ファイルを照合する',
  ])('%s: files the two added criteria even when the card lost them', async (title) => {
    const { jury, person } = await filed({ title });
    expect(jury.slice(0, 4)).toEqual(HEAD);
    // An errand-like title (掃除) hands the other criteria to the person.
    expect([...jury, ...person]).toContain(PROPOSED);
  });

  test('the draft the server built is filed with the added criteria', async () => {
    const draft = await buildSupervisorDraft(source(), {
      text: '残ったプロセスを止めるタスクを起票して',
      title: '残ったプロセスを止める',
      doItems: [],
      outOfScope: [],
      proposedCriteria: [PROPOSED],
    });
    const { jury } = await filed({
      title: '残ったプロセスを止める',
      description: draft.description,
      acceptanceCriteria: [...draft.fixedCriteria, PROPOSED],
    });
    expect(jury).toEqual([...HEAD, PROPOSED]);
  });

  test('keeps criteria the card showed in the jury column after the title was edited', async () => {
    const { jury, person } = await filed({
      title: '画面の文言を直す',
      acceptanceCriteria: [PROPOSED, COMPLETENESS_CRITERIA[0]],
    });
    expect(jury.slice(0, 4)).toEqual(HEAD);
    for (const c of COMPLETENESS_CRITERIA) expect(person).not.toContain(c);
  });

  test('an errand stays an errand despite the isolation caution in its description', async () => {
    const description = ['## 目的', '「倉庫の掃除」', '', '## 注意', `- ${ISOLATION_CAUTION}`].join(
      '\n',
    );
    const mine = '倉庫の床がきれいになったことを自分で見る';
    const { jury, person } = await filed({
      title: '倉庫の掃除',
      description,
      acceptanceCriteria: [mine],
    });
    expect(jury).toEqual(HEAD);
    expect(person).toEqual([mine]);
    // The caution is left out of the classification only, not of the task.
    expect(created[0].description).toBe(description);
  });

  test('words only under 背景, 範囲外 or 注意 add nothing', async () => {
    const description = [
      '## 目的',
      '「画面の文言を直す」',
      '## 背景',
      '- #1 古いログを削除する（状態: todo）',
      '## やること',
      '1. 文言を直す',
      '## 範囲外',
      '- 一時ファイルを掃除する',
      '## 注意',
      '- 実ファイルを照合する',
    ].join('\n');
    const { jury } = await filed({ title: '画面の文言を直す', description });
    for (const c of COMPLETENESS_CRITERIA) expect(jury).not.toContain(c);
  });

  test('a task without draftKind gets neither the fixed nor the added criteria', async () => {
    await create({
      confirmed: true,
      task: { title: '古い一時ファイルを掃除する', themeId: 1, acceptanceCriteria: [PROPOSED] },
    });
    const all = [
      ...(created[0].acceptanceCriteria as string[]),
      ...(created[0].userAcceptanceChecks as string[]),
    ];
    for (const c of HEAD) expect(all).not.toContain(c);
  });
});
