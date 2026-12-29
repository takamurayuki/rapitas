// @ts-nocheck — Loosely-typed mock setup; types are not the concern of this test file.
/**
 * task-create-filing-gaps.test
 *
 * POST /tasks tells an agent which spec items its new task is missing
 * (task 2119), and leaves the response alone for people and subtasks.
 */
import { describe, it, expect, mock } from 'bun:test';

const SPEC_COLUMNS = ['goals', 'constraints', 'acceptanceCriteria', 'userAcceptanceChecks'];

// Mirrors the stored row: createTask keeps the spec lists as JSON strings or null.
const createTask = mock(async (_db, data) => {
  const row = { id: 7, ...data };
  for (const column of SPEC_COLUMNS) {
    row[column] = data[column] ? JSON.stringify(data[column]) : null;
  }
  return row;
});

mock.module('../../config/database', () => ({ prisma: {} }));
mock.module('../../config', () => ({
  prisma: {},
  getProjectRoot: () => '/tmp/rapitas-test',
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));
mock.module('../../services/task/task-service', () => ({
  createTask,
  updateTask: mock(async () => ({})),
  cleanupDuplicateSubtasks: mock(async () => ({})),
  cleanupAllDuplicateSubtasks: mock(async () => ({})),
  attachBlockedCauses: mock(async (x) => x),
  attachAutoRunCardStatus: mock(async (x) => x),
}));
mock.module('../../services/workflow/subtask-split-guard', () => ({
  warnIfSubtaskCreatedDuringDisabledSplit: mock(async () => {}),
}));

const { tasksRoutes } = await import('./tasks');
const { taskMutationRoutes } = await import('./core/task-mutation-routes');

const FULL = {
  goals: ['起票の抜けがその場で分かる'],
  constraints: ['起票は拒否しない'],
  acceptanceCriteria: ['応答のテストが通る'],
};

const DEPENDENCY_NOTE =
  'ほかのタスクの後に始めるものは PUT /tasks/7/dependencies に {"dependsOn":[先に終えるタスクのID]} で登録してください。';
const DECISION_NOTE =
  '人の判断・契約・費用が要るものは PATCH /tasks/7 の autoRunExcluded を true にしてください。';
const ORIGIN_NOTE =
  '元のタスクの番号は POST /tasks の本文の originTaskId で指定し、この起票の分は PATCH /tasks/7 に {"originTaskId":元の番号} を送って記録してください。';

async function post(body: Record<string, unknown>, source?: string) {
  const res = await tasksRoutes.handle(
    new Request('http://localhost/tasks', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(source ? { 'X-Rapitas-Source': source } : {}),
      },
      body: JSON.stringify({ title: 'ログに理由を残す', ...body }),
    }),
  );
  return { status: res.status, json: await res.json() };
}

const fields = (json) => json.filingGaps.map((gap) => gap.field);
// filingIssues goes to every source (task 2183); scenes 4 and 5 are about the gaps and notes.
const withoutIssues = ({ filingIssues: _issues, ...rest }) => rest;
const stored = () => createTask.mock.results.at(-1).value;

describe('POST /tasks filing gaps', () => {
  it('scene 1: names every missing item and how to fill it', async () => {
    const { status, json } = await post({});
    expect(status).toBe(200);
    expect(json.id).toBe(7);
    expect(fields(json)).toEqual(['goals', 'constraints', 'acceptanceCriteria']);
    for (const gap of json.filingGaps) {
      expect(gap.howToFix).toContain(`PATCH /tasks/7 の ${gap.field}`);
    }
    expect(json.filingNotes).toEqual([DEPENDENCY_NOTE, DECISION_NOTE, ORIGIN_NOTE]);

    // The production entry itself: taskMutationRoutes' POST /, without the /tasks mount.
    const direct = await taskMutationRoutes.handle(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'ログに理由を残す' }),
      }),
    );
    expect(await direct.json()).toEqual(json);
  });

  it('taskMutationRoutes POST / returns the originTaskId note from buildFilingReport', async () => {
    const res = await taskMutationRoutes.handle(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'ログに理由を残す' }),
      }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).filingNotes).toContain(ORIGIN_NOTE);
  });

  it('scene 2: returns an empty list when all three are written', async () => {
    const { status, json } = await post(FULL);
    expect(status).toBe(200);
    expect(json.filingGaps).toEqual([]);
    expect(json.filingNotes).toEqual([DEPENDENCY_NOTE, DECISION_NOTE, ORIGIN_NOTE]);
  });

  it('reports only goals when only goals are missing', async () => {
    const { json } = await post({ ...FULL, goals: undefined });
    expect(fields(json)).toEqual(['goals']);
  });

  it('reports only constraints when only constraints are missing', async () => {
    const { json } = await post({ ...FULL, constraints: undefined });
    expect(fields(json)).toEqual(['constraints']);
  });

  it('reports only acceptanceCriteria when only criteria are missing', async () => {
    const { json } = await post({ ...FULL, acceptanceCriteria: undefined });
    expect(fields(json)).toEqual(['acceptanceCriteria']);
  });

  it('treats blank entries as missing', async () => {
    const { json } = await post({ goals: [], constraints: ['  '], acceptanceCriteria: [''] });
    expect(fields(json)).toEqual(['goals', 'constraints', 'acceptanceCriteria']);
  });

  it('counts userAcceptanceChecks as a completion criterion', async () => {
    const { json } = await post({
      ...FULL,
      acceptanceCriteria: undefined,
      userAcceptanceChecks: ['画面で確かめる'],
    });
    expect(json.filingGaps).toEqual([]);
  });

  it('scene 4: adds no gaps or notes for ui and operator', async () => {
    for (const source of ['ui', 'operator']) {
      const { json } = await post({}, source);
      expect(withoutIssues(json)).toEqual(await stored());
    }
  });

  it('scene 5: adds no gaps or notes to a subtask response', async () => {
    const { json } = await post({ parentId: 3 });
    expect(withoutIssues(json)).toEqual(await stored());
  });

  it('treats other sources like no header and ignores case', async () => {
    const upper = await post({}, 'UI');
    expect(withoutIssues(upper.json)).toEqual(await stored());
    for (const source of ['agent', 'constructor']) {
      const { json } = await post({}, source);
      expect(fields(json)).toEqual(['goals', 'constraints', 'acceptanceCriteria']);
    }
  });
});
