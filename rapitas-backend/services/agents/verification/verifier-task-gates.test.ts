/**
 * verifier-task-gates.test
 *
 * Boundaries of the tamper tripwire's "was this protected file planned?" rule:
 * a plan.md declaration fence listing files is the only source when present;
 * without a usable fence the older body-based matching is unchanged.
 */
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { parsePlanFiles } from './scope-check';
import { tamperCheck } from './verifier-task-gates';
import { findProtectedPlanPaths } from '../../workflow/protected-plan-paths';

const PROTECTED = 'rapitas-backend/services/agents/verification/x.ts';
const BODY = [
  '## 変更予定ファイル',
  '',
  '- `services/agents/verification/x.ts` は変更しません',
  '',
].join('\n');

const fence = (json: string) => [BODY, '```json:plan-declaration', json, '```'].join('\n');
const declaring = (...files: string[]) => fence(JSON.stringify({ version: 1, files }));

/** Same arguments as the two production callers pass. */
const run = (plan: string, changed: string[] = [PROTECTED]) =>
  tamperCheck(changed, parsePlanFiles(plan), plan);

describe('tamperCheck — a declaration with files is the only source', () => {
  test('a body mention outside the declaration is not planned', () => {
    const result = run(declaring('src/foo.ts'));
    expect(result?.ok).toBe(false);
    expect(result?.errorCount).toBe(1);
    expect(result?.details).toContain(PROTECTED);
    expect(result?.details).toContain('宣言の files');
  });

  test.each([
    ['repo-relative', PROTECTED],
    ['package-relative', 'services/agents/verification/x.ts'],
    ['recursive glob', 'services/agents/verification/**'],
    ['directory', 'services/agents/verification/'],
    ['backslashes', 'rapitas-backend\\services\\agents\\verification\\x.ts'],
    ['single-character glob', 'services/agents/verification/?.ts'],
  ])('passes when declared as %s', (_name, entry) => {
    expect(run(declaring(entry))?.ok).toBe(true);
  });

  test('a bare file name does not cover the protected file', () => {
    expect(run(declaring('x.ts'))?.ok).toBe(false);
  });

  test('only the undeclared one of two protected files is reported', () => {
    const second = 'rapitas-backend/services/agents/verification/y.ts';
    const result = run(declaring(PROTECTED), [PROTECTED, second]);
    expect(result?.errorCount).toBe(1);
    expect(result?.details).toContain(second);
  });

  test('an allowlist passed as plan files is ignored', () => {
    expect(tamperCheck([PROTECTED], [PROTECTED], declaring('src/foo.ts'))?.ok).toBe(false);
  });

  test('no protected change returns null', () => {
    expect(run(declaring('src/foo.ts'), ['src/foo.ts'])).toBeNull();
  });
});

describe('tamperCheck — without a usable declaration the body rule is unchanged', () => {
  test.each([
    ['no fence', BODY],
    ['empty files', declaring()],
    ['broken JSON', fence('{"files": [')],
  ])('%s: the body mention still counts', (_name, plan) => {
    expect(run(plan)?.ok).toBe(true);
  });

  test.each([null, undefined, ''])('plan content %p falls back to plan files', (content) => {
    expect(tamperCheck([PROTECTED], [PROTECTED], content)?.ok).toBe(true);
    expect(tamperCheck([PROTECTED], null, content)?.ok).toBe(false);
  });
});

describe('親ディレクトリの宣言も人の承認を必要とする', () => {
  test.each([
    'services/agents',
    'rapitas-backend',
    'services',
    './services//agents',
    'services//agents/verification/x.ts',
  ])('%s は改ざん検知で許可されるなら承認保留になる', (path) => {
    const plan = declaring(path);
    expect(run(plan)?.ok).toBe(true);
    expect(findProtectedPlanPaths(plan)).not.toEqual([]);
  });
});

describe('親ディレクトリ宣言の両自動承認経路', () => {
  let support: typeof import('../../workflow/workflow-runner.phases.test-support');
  let approve: typeof import('../../workflow/plan-auto-approve').maybeAutoApprovePlan;

  beforeAll(async () => {
    // 既存の runner 用 DB・通知モックを共有し、保留判定と承認関数は実物を使う。
    support = await import('../../workflow/workflow-runner.phases.test-support');
    const { prisma } = await import('../../../config/database');
    mock.module('../../../config/database', () => ({
      prisma: {
        ...prisma,
        task: {
          ...prisma.task,
          findUnique: async () => ({
            id: support.QUEUE_ITEM.taskId,
            autoApprovePlan: false,
            parentId: null,
            workflowStatus: 'plan_created',
            status: 'in-progress',
            updatedAt: support.fixtures.updatedAt,
            themeId: null,
            forbiddenChangeOverride: false,
          }),
        },
        activityLog: { create: async () => ({}) },
      },
      ensureDatabaseConnection: async () => {},
    }));
    mock.module('../../workflow/plan-approval-queue-sync', () => ({
      syncAfterPlanApprovalAndNotifyTheme: async () => ({ released: 0 }),
    }));
    mock.module('../../memory/decision-journal', () => ({ recordPlanDecision: async () => {} }));
    ({ maybeAutoApprovePlan: approve } = await import('../../workflow/plan-auto-approve'));
  });

  beforeEach(() => {
    support.resetMocks();
    support.resetRunner();
    support.fixtures.planApproval = {
      id: support.QUEUE_ITEM.taskId,
      autoApprovePlan: false,
      parentId: null,
    };
    support.fixtures.userSettings = { autoApprovePlan: true };
    support.fixtures.states = [
      support.state({ workflowStatus: 'plan_created' }),
      support.state({ workflowStatus: 'completed', status: 'done' }),
    ];
  });

  for (const route of ['保存', 'runner'] as const) {
    test.each(['services/agents', 'rapitas-backend', 'prisma', '.github'])(
      `${route}: %s は承認待ちになり対象を metadata に残す`,
      async (path) => {
        support.fixtures.planContent = declaring(path);
        if (route === '保存') {
          expect(await approve(support.QUEUE_ITEM.taskId, 'ja', { autoAdvance: false })).toEqual({
            newStatus: 'plan_created',
            autoApproved: false,
          });
        } else {
          await support.runAndSettle(support.WorkflowRunner.getInstance());
          expect(support.updateStatusMock).toHaveBeenCalledWith(
            support.QUEUE_ITEM.id,
            'waiting_approval',
            { currentPhase: 'plan_created' },
          );
        }
        expect(support.taskUpdateManyMock).not.toHaveBeenCalled();
        expect(support.recordedTransitions).toHaveLength(1);
        expect(support.recordedTransitions[0]).toMatchObject({
          cause: 'plan_forbidden_change_hold',
          metadata: { paths: [path], protectedPaths: [path] },
        });
      },
    );

    test(`${route}: 保護対象を含まない親ディレクトリは自動承認する`, async () => {
      support.fixtures.planContent = declaring('services/agent');
      if (route === '保存') {
        expect(
          (await approve(support.QUEUE_ITEM.taskId, 'ja', { autoAdvance: false })).autoApproved,
        ).toBe(true);
      } else {
        await support.runAndSettle(support.WorkflowRunner.getInstance());
      }
      expect(support.taskUpdateManyMock).toHaveBeenCalledTimes(1);
    });
  }
});
