/**
 * plan-declaration-files.routes tests
 *
 * POST /workflow/tasks/:taskId/plan-declaration/files (task 1892): a person adds
 * named files to the approved plan's declaration and the implementer resumes
 * without a planner run. Runs the real apply, resume and redispatch handlers.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  PLANNED,
  advanceWorkflow,
  enqueue,
  pause,
  persistPlanRevisionCore,
  planWith,
  planWrites,
  reconcile,
  releaseHalt,
  resetStore,
  store,
  warn,
} from './plan-declaration-files.routes.test-helpers';
import { tamperCheck } from '../../services/agents/verification/verifier-task-gates';
import { parsePlanDeclaration } from '../../services/workflow/plan-deviation/declaration-parser';

const { default: routes } = await import('./plan-declaration-files.routes');

const GATE = 'rapitas-backend/services/agents/verification/verifier-project-lint.ts';
const OTHER_GATE = 'rapitas-backend/services/agents/verification/test-triage.spawn.test.ts';
const REASON = 'mergeChecks への数行が必要';

const post = async (
  body: unknown,
  headers: Record<string, string> = { 'x-rapitas-source': 'operator' },
  taskId: string | number = 1,
) => {
  const res = await routes.handle(
    new Request(`http://localhost/workflow/tasks/${taskId}/plan-declaration/files`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
  // A 500 has no JSON body here: the app-wide error handler is not mounted on this route.
  const json = res.status === 500 ? {} : await res.json();
  return { status: res.status, json: json as Record<string, unknown> };
};
const add = (...files: string[]) => post({ files, reason: REASON });
const declared = () => parsePlanDeclaration(store.plan).declaration.files;

/** Nothing changed and nobody was started. */
const expectUntouched = () => {
  expect(planWrites()).toBe(0);
  expect(store.workflowStatus).toBe('awaiting_question');
  expect(store.transitions).toEqual([]);
  expect(enqueue).not.toHaveBeenCalled();
};

beforeEach(resetStore);

describe('POST /workflow/tasks/:taskId/plan-declaration/files', () => {
  test('adds one protected file, records it and resumes without a planner run', async () => {
    const res = await add(GATE);

    expect(res).toEqual({
      status: 200,
      json: {
        success: true,
        taskId: 1,
        workflowStatus: 'in_progress',
        added: [GATE],
        alreadyDeclared: [],
      },
    });
    expect(declared()).toEqual([PLANNED, GATE]);
    expect(store.workflowStatus).toBe('in_progress');
    expect(store.transitions).toHaveLength(1);
    expect(store.transitions[0]).toMatchObject({
      cause: 'question_resolved',
      toStatus: 'in_progress',
      metadata: {
        sourceLabel: 'オペレーター代理回答',
        declarationAddition: {
          files: [GATE],
          added: [GATE],
          alreadyDeclared: [],
          reason: REASON,
          by: 'オペレーター代理回答',
          source: 'operator',
        },
      },
    });
    const { operatorAnswer } = store.transitions[0].metadata as {
      operatorAnswer: { answer: string };
    };
    expect(operatorAnswer.answer).toContain(GATE);
    expect(store.question).toContain(REASON);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(advanceWorkflow).toHaveBeenCalledTimes(0);
    expect(persistPlanRevisionCore).toHaveBeenCalledTimes(0);
    expect(releaseHalt).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledWith(1, 'answer');
  });

  test.each([
    ['no header', {}],
    ['agent', { 'x-rapitas-source': 'agent' }],
    ['supervisor', { 'x-rapitas-source': 'supervisor' }],
    ['constructor', { 'x-rapitas-source': 'constructor' }],
  ])('rejects non-human callers with 400 (%s)', async (_label, headers) => {
    const res = await post({ files: [GATE], reason: REASON }, headers);

    expect(res.status).toBe(400);
    expect(warn).toHaveBeenCalled();
    expectUntouched();
    expect(declared()).toEqual([PLANNED]);
  });

  test.each([
    ['rapitas-backend/services/agents/verification/', 'directory'],
    ['rapitas-backend/services/agents/verification', 'not_a_file'],
    ['rapitas-backend/services/**/a.ts', 'glob'],
    ['rapitas-backend/services/a?.ts', 'glob'],
    ['rapitas-backend/services/{a,b}.ts', 'glob'],
  ])('rejects directories and globs (%s)', async (file, reason) => {
    const res = await add(file);

    expect(res.status).toBe(400);
    expect(res.json.rejected).toEqual([{ file, reason }]);
    expectUntouched();
  });

  test.each([
    'rapitas-backend/prisma/schema/task.prisma',
    'rapitas-backend/Prisma/Schema/task.prisma',
    'rapitas-backend\\prisma\\schema\\task.prisma',
  ])('rejects schema files (%s)', async (file) => {
    const res = await add(file);

    expect(res.status).toBe(400);
    expect(res.json.rejected).toEqual([{ file, reason: 'schema_path' }]);
    expectUntouched();
  });

  test.each([
    ['no plan', null, 'plan_missing'],
    ['no declaration', '# plan\n', 'plan_declaration_unreadable'],
    ['broken JSON', '```json:plan-declaration\n{"files":[\n```\n', 'plan_declaration_unreadable'],
    ['empty files', planWith([]), 'plan_declaration_unreadable'],
  ])('rejects a missing or unreadable declaration (%s)', async (_label, plan, error) => {
    store.plan = plan;

    const res = await add(GATE);

    expect(res.status).toBe(409);
    expect(res.json.error).toBe(error);
    expect(store.plan).toBe(plan);
    expectUntouched();
  });

  test('tamperCheck passes only the added file', async () => {
    const check = (files: string[]) => tamperCheck(files, [], store.plan)?.ok;
    expect(check([GATE])).toBe(false);

    await add(GATE);

    expect(check([GATE])).toBe(true);
    expect(check([OTHER_GATE])).toBe(false);
    expect(check([GATE, OTHER_GATE])).toBe(false);
  });

  test.each([
    ['no body', null],
    ['no files', { reason: REASON }],
    ['empty files', { files: [], reason: REASON }],
    ['files not an array', { files: GATE, reason: REASON }],
    ['blank reason', { files: [GATE], reason: '   ' }],
    ['no reason', { files: [GATE] }],
  ])('rejects an empty request (%s)', async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    expectUntouched();
  });

  test('rejects an invalid or unknown task', async () => {
    expect((await post({ files: [GATE], reason: REASON }, undefined, '1e2')).status).toBe(400);
    expect((await post({ files: [GATE], reason: REASON }, undefined, 404)).status).toBe(404);
    expectUntouched();
  });

  test('rejects the whole request when one entry is invalid', async () => {
    const res = await add(GATE, 'a.ts', 'rapitas-backend/services/*.ts');

    expect(res.status).toBe(400);
    expect(res.json.rejected).toEqual([
      { file: 'a.ts', reason: 'no_separator' },
      { file: 'rapitas-backend/services/*.ts', reason: 'glob' },
    ]);
    expect(declared()).toEqual([PLANNED]);
    expectUntouched();
  });

  test('resumes without rewriting when already declared', async () => {
    store.plan = planWith(['services/agents/verification/verifier-project-lint.ts']);

    const res = await add(GATE);

    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ added: [], alreadyDeclared: [GATE] });
    expect(planWrites()).toBe(0);
    expect(store.workflowStatus).toBe('in_progress');
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test('lets only one of two concurrent requests through', async () => {
    const results = await Promise.all([add(GATE), add(OTHER_GATE)]);

    expect(results.map((r) => r.status)).toEqual([200, 409]);
    expect(results[1].json.error).toBe('not_awaiting_question');
    expect(planWrites()).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  test('does not overwrite a plan changed meanwhile', async () => {
    const replaced = planWith(['rapitas-backend/services/other/other.ts']);
    store.afterPlanRead = () => {
      store.plan = replaced;
      store.planVersion++;
    };

    const res = await add(GATE);

    expect(res.status).toBe(409);
    expect(res.json.error).toBe('plan_changed');
    expect(store.plan).toBe(replaced);
    expect(store.workflowStatus).toBe('awaiting_question');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test.each<[string, Parameters<typeof pause>]>([
    ['a dedicated question', ['plan_decision_question']],
    ['a planner question', ['file_saved:question', { previousStatus: 'research_done' }]],
    [
      'a completion confirmation',
      ['file_saved:question', { previousStatus: 'in_progress', kind: 'completion_confirmation' }],
    ],
    ['a spec change', ['intake_question', { previousStatus: 'in_progress' }]],
  ])('accepts only an implementation continuation question (%s)', async (_label, args) => {
    pause(...args);

    const res = await add(GATE);

    expect(res.status).toBe(409);
    expect(res.json.error).toBe('not_implementation_question');
    expectUntouched();
  });

  test('refuses a task that is not waiting on a question', async () => {
    store.workflowStatus = 'in_progress';

    const res = await add(GATE);

    expect(res.status).toBe(409);
    expect(res.json.error).toBe('not_awaiting_question');
    expect(planWrites()).toBe(0);
  });

  test('judges a restored pause by its original cause', async () => {
    const restore = () =>
      pause('reconciler_restore_question_pause', { kind: 'execution_continuation' });
    restore();
    expect((await add(GATE)).status).toBe(200);

    resetStore();
    pause('criteria_review_question');
    restore();
    expect((await add(GATE)).json.error).toBe('not_implementation_question');
    expectUntouched();
  });

  test('a retry after a failed resume still resumes', async () => {
    store.failNextResume = true;
    expect((await add(GATE)).status).toBe(500);
    expect(declared()).toEqual([PLANNED, GATE]);
    expect(store.workflowStatus).toBe('awaiting_question');

    const retry = await add(GATE);

    expect(retry.status).toBe(200);
    expect(retry.json).toMatchObject({ added: [], alreadyDeclared: [GATE] });
    expect(planWrites()).toBe(1);
    expect(store.workflowStatus).toBe('in_progress');
    // The retry's record still names the file, the reason and who asked.
    expect(store.transitions[0].metadata.declarationAddition).toMatchObject({
      files: [GATE],
      reason: REASON,
      by: 'オペレーター代理回答',
    });
  });

  test('changes nothing when the plan cannot be read', async () => {
    store.failPlanRead = true;

    expect((await add(GATE)).status).toBe(500);
    expectUntouched();
  });
});
