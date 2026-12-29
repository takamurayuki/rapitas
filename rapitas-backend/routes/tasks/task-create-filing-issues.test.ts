// @ts-nocheck — Loosely-typed mock setup; types are not the concern of this test file.
/**
 * task-create-filing-issues.test
 *
 * POST /tasks returns the writing mistakes of the new task as `filingIssues`
 * (task 2183): advice only, for every source, and never a reason to fail the
 * filing.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

const SPEC_COLUMNS = ['goals', 'constraints', 'acceptanceCriteria', 'userAcceptanceChecks'];

// Mirrors the stored row: createTask keeps the spec lists as JSON strings or null.
const createTask = mock(async (_db, data) => {
  const row = { id: 7, ...data };
  for (const column of SPEC_COLUMNS) {
    row[column] = data[column] ? JSON.stringify(data[column]) : null;
  }
  return row;
});

const logged = { error: mock(() => {}), warn: mock(() => {}) };
const noopLogger = { info: () => {}, debug: () => {}, ...logged };

mock.module('../../config/database', () => ({ prisma: {} }));
mock.module('../../config', () => ({
  prisma: {},
  getProjectRoot: () => '/tmp/rapitas-test',
  createLogger: () => noopLogger,
}));
mock.module('../../config/logger', () => ({ createLogger: () => noopLogger }));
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

// Scene 7 makes the inspection throw; every other test runs the real one.
// NOTE: The function is taken out before mock.module — Bun rebinds the module
// namespace to the mock, so calling through `real` afterwards would recurse.
const { buildFilingIssues: realBuildFilingIssues } =
  await import('../../services/task/task-filing-issues');
let failInspection = false;
mock.module('../../services/task/task-filing-issues', () => ({
  buildFilingIssues: (...args) => {
    if (failInspection) throw new Error('inspection broke');
    return realBuildFilingIssues(...args);
  },
}));

const { tasksRoutes } = await import('./tasks');

const FULL = {
  goals: ['起票の抜けがその場で分かる'],
  constraints: ['起票は拒否しない'],
  acceptanceCriteria: ['`task-create-filing-issues.test.ts` が通る'],
};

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

const codes = (json) => json.filingIssues.map((issue) => issue.code);

beforeEach(() => {
  failInspection = false;
  logged.error.mockClear();
  logged.warn.mockClear();
});

describe('POST /tasks filing issues', () => {
  it('scene1 missing_goals: files the task and reports one missing_goals', async () => {
    const { status, json } = await post({ ...FULL, goals: undefined });
    expect(status).toBe(200);
    expect(json.id).toBe(7);
    expect(codes(json)).toEqual(['missing_goals']);
    expect(json.filingIssues[0].message).toContain('ゴールが空');
  });

  it('scene2 missing_constraints: reports an empty constraints list', async () => {
    const { json } = await post({ ...FULL, constraints: undefined });
    expect(codes(json)).toEqual(['missing_constraints']);
    expect(json.filingIssues[0].message).toContain('制約が空');
  });

  it('scene3 prior_artifact: advises research.md か verify.md', async () => {
    const { json } = await post({ ...FULL, acceptanceCriteria: ['research.md に原因の表がある'] });
    const issue = json.filingIssues.find((i) => i.code === 'prior_artifact');
    expect(issue).toBeDefined();
    expect(issue.suggestion).toContain('research.md か verify.md に');
  });

  // Task 2192: the filing route must apply the boundary-checked rule, not a substring match.
  it.each([
    'docs/release-plan.md に手順の表が追加されている',
    'docs/release-research.md に調査の表が追加されている',
    'my-plan.md に手順がある',
    'plan.md.bak に手順がある',
  ])('2192 alias file name does not raise prior_artifact: %s', async (criterion) => {
    const { json } = await post({ ...FULL, acceptanceCriteria: [criterion] });
    expect(codes(json)).not.toContain('prior_artifact');
  });

  it('2192 a real plan.md beside an alias still raises prior_artifact with its own name', async () => {
    const { json } = await post({
      ...FULL,
      acceptanceCriteria: ['plan.md に手順があり docs/release-verify.md も更新する'],
    });
    const issue = json.filingIssues.find((i) => i.code === 'prior_artifact');
    expect(issue).toBeDefined();
    expect(issue.suggestion).toContain('plan.md か verify.md に');
  });

  it('2192 only the offending criterion of several is flagged', async () => {
    const { json } = await post({
      ...FULL,
      acceptanceCriteria: ['docs/release-plan.md に表がある', 'research.md に原因がある'],
    });
    const hits = json.filingIssues.filter((i) => i.code === 'prior_artifact');
    expect(hits).toHaveLength(1);
    expect(hits[0].suggestion).toContain('research.md か verify.md に');
  });

  it('scene4 both named: prior_artifact does not hit', async () => {
    const { json } = await post({
      ...FULL,
      acceptanceCriteria: ['research.md か verify.md に原因の表がある'],
    });
    expect(codes(json)).not.toContain('prior_artifact');
  });

  it('scene5 unreachable: reports an existing rule with its code and suggestion', async () => {
    const { json } = await post({ ...FULL, acceptanceCriteria: ['CI がすべて通ること'] });
    const issue = json.filingIssues.find((i) => i.code === 'unreachable');
    expect(issue).toBeDefined();
    expect(issue.message.length).toBeGreaterThan(0);
    expect(issue.suggestion.length).toBeGreaterThan(0);
  });

  it('scene6 empty array: a sound spec gets an empty list', async () => {
    const { json } = await post(FULL);
    expect(json.filingIssues).toEqual([]);
  });

  it('scene7 inspection throws: the task is filed, filingIssues is absent, the log keeps it', async () => {
    failInspection = true;
    const { status, json } = await post(FULL);
    expect(status).toBe(200);
    expect(json.id).toBe(7);
    expect('filingIssues' in json).toBe(false);
    expect(logged.warn.mock.calls.length + logged.error.mock.calls.length).toBeGreaterThan(0);
  });

  it('human and child get filingIssues, but not filingGaps', async () => {
    for (const source of ['ui', 'operator']) {
      const { json } = await post({}, source);
      expect(codes(json)).toEqual(['missing_goals', 'missing_constraints']);
      expect('filingGaps' in json).toBe(false);
      expect('filingNotes' in json).toBe(false);
    }
    const child = await post({ parentId: 3 });
    expect(codes(child.json)).toEqual(['missing_goals', 'missing_constraints']);
    expect('filingGaps' in child.json).toBe(false);
  });

  it('empty criteria no crash: no criteria means no criterion issue', async () => {
    const { status, json } = await post({ ...FULL, acceptanceCriteria: undefined });
    expect(status).toBe(200);
    expect(json.filingIssues).toEqual([]);
  });

  it('keeps filingGaps beside filingIssues for an agent', async () => {
    const { json } = await post({ ...FULL, goals: undefined });
    expect(json.filingGaps.map((g) => g.field)).toEqual(['goals']);
    expect(codes(json)).toEqual(['missing_goals']);
  });
});
